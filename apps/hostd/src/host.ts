import { acpPromptExtras } from "./acpRecovery.ts";
import { buildAcpPromptFailureEvent } from "./acpConfigReceipt.ts";
import { HERDR_APP_CREATE_TIMEOUT_MS, HERDR_WORKSPACES_SWR_BUDGET_MS, executeFastSpaceRenameRpc, isHerdrCommandTimeoutError, raceSwrWithFallback, runFastViaApp } from "./spaceFastPath.ts";
import { isFoldedQuestion, LiveQuestions } from "./liveQuestion.ts";
import { callSummary } from "./rpcSummary.ts";
import { InlineQuotaRecovery, foregroundEventRole } from "./inlineQuotaRecovery.ts"; import { TransientAutoResumeEngine } from "./transientAutoResume.ts";
import { ProjectHandoff } from "./projectHandoff.ts";
import { WorkspaceImports } from "./workspaceImport.ts"; import { ServerMigrationManager, createHostRelayCutoverHandlers, type WelcomeWaiter } from "./serverMigration.ts";
import { GuardedIdleClose, type GuardedTerminalBackend } from "./guardedIdleClose.ts";
import { OngoingGoalGuardRegistry, ongoingGoalIdentity } from "./ongoingGoalGuard.ts";
import {
  AcpAssistantRunner, evaluateAssistantToolPermission, resolveAssistantHome, shouldIsolateNativeToolsForHarness,
  loadAcpSavedSessions, persistAcpSavedSessions, type AcpSavedSession,
} from "./acpAssistantRunner.ts";
import { analyzeShellCommandForTrust, ensureWorkspaceTrustForCommand, prepareShellCommandTrust } from "./codexTrust.ts";

/**
 * Decides whether an idle `hc` terminal within its recent 15s startup/transition window
 * should be scanned (or re-scanned) for interactive startup dialogs such as folder-trust
 * (`Do you trust the files in this folder?`) or login modals.
 */
export function shouldRescanStartupIdleAgent(opts: {
  rawSig: string;
  hasSessionKey: boolean;
  turn: number;
  nowMs: number;
  recentSinceMs: number;
  prevScan: { sig: string; settled: boolean; at: number } | undefined;
}): boolean {
  const elapsedSinceTransition = opts.nowMs - opts.recentSinceMs;
  if (elapsedSinceTransition < 0 || elapsedSinceTransition > 15_000) return false;
  if (!opts.prevScan || opts.prevScan.sig !== opts.rawSig) return true;
  if (opts.prevScan.settled) return false;
  if (!opts.hasSessionKey && opts.turn <= 0 && opts.nowMs - opts.prevScan.at >= 450) {
    return true;
  }
  return false;
}
import {
  canSyncSkillSettings,
  ensureExperimentalHrpCollabSkill,
  getHrpSkillStatusReport,
  installHrpSkillForDetectedHarnesses,
} from "./hrpSkill.ts";
import { isUnboundLiveAgent, SessionBindings } from "./sessionBinding.ts";
import { SessionDropGraceTracker } from "./sessionStreamGrace.ts";
import { StaleBlockedResumeTracker, UnboundAgentBindEscalator, buildEmptyHostUsageResult, canResumeStaleBlocked, computeStreamCatchupDelivery, fetchThreadPageWithAnchorSeek, parseSessionStreamCatchupParams, shouldRunFollowupDarwinFdProbe } from "./sessionSyncHelpers.ts";
import { HerdrDocCoalescer, loadPersistedLaunches, savePersistedLaunches } from "./sessionBindingPersistence.ts";
import { assertStillBound, discoverTabPeers } from "./peerDiscovery.ts";
import { HostMetricsSampler } from "./hostMetrics.ts";
import { AssistantServiceManager, AssistantWorkspaceError, handleAssistantServiceRpc } from "./assistantWorkspace.ts";
import { assertHcTargetAcceptsInput, formatOperatorTargetGuardError } from "./hcTargetGuard.ts";
import { PeerTimeline, peerEnvelope, peerReplyEnvelope } from "./peerTimeline.ts";
import { DeliverablesRegistry, type DeliverableControlRequest } from "./deliverablesRegistry.ts";
import { createHostDirectP2pStack, type HostDirectP2pStack } from "./udpDirect.ts";
import { ReplacedRecoveryTracker, detachPreviousRelaySocket, type ReplacedEventInfo } from "./replacedRecovery.ts"; import { DarwinLsofCooldownGate } from "./darwinLsofGuard.ts"; import { createHostTestSandbox, resolveSandboxProbeSkips, type HostTestSandboxConfig } from "./hostTestSandbox.ts";
import { mkdirSync, statSync } from "node:fs";
import { homedir, hostname, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { WebSocket } from "ws";
import {
  privateRpcPayload, safePrivateRpcError, FILES_LIMITS, HOST_WS_CLOSE_REPLACED_CODE, SILENT_USAGE_SAMPLE_LIMIT,
  SILENT_USAGE_SAMPLE_TIMEOUT_MS, isModelSelectionCurrent, rankHarnessesByUsage, type OnboardingUsageSample,
  matchesSwitchTarget, hasVerifiedModelHandoff, HARNESS_ICON_MAX, PROTOCOL_VERSION, WEBRTC_GATHER_BUDGET_MS,
  agentKey, buildSubagentRelayMessage, classifySlashAction, encodeBinaryPortalStreamFrame, encodePortalVideoFrame,
  portalMimeToCodec, extractTerminalQueuedMessages, getRewindCapabilityInfo, isAntigravityHarness,
  isKnownAgentHarness, parseAgentKey, resolveHcSenderAgentKey, rowsChange, sanitizePlausibleModelId,
  type Agent, normalizeSwitchHarness, parseTerminalModelAndThinking, parseModelSwitchText,
  parseConvPos, type AgentModelsResult, type AgentProcessInfo, type AgentInteraction, type AgentListeningPort,
  type AgentSource, type AgentStatus, type ConvEvent, type HerdrDoc,
  type HostToolId,
  type HostUsageResult,
  type HostUsageWindow,
  type LayoutSpace,
  type PeerAgentRef,
  type SpaceInfo,
  type UsageRow,
  type Device,
  type ClientFrame,
  type PortalBinaryFrameMeta,
  type PortalFramePayload,
  type RpcError,
  type RpcMethod,
  type RpcMethods,
  type RpcResult,
  type ServerFrame,
  type StreamKind,
  type TerminalDataEvent,
  type TerminalDisplay,
  type TerminalRowsEvent,
} from "@herdr-pocket/protocol";
import {
  HcAdapter, endsInPanel, demotedFinishedStatus, detectScreenInteraction,
  hasIdleComposerScreen, isAntigravityReviewBlockCandidate, isFalseAntigravityWorkingState,
  isFalseWorkingCandidateHarness, isFalseWorkingState, isFalseBlockedCandidate, isFalseBlockedState,
  type AppNames, type HcTerminal,
} from "./hc.ts";
import {
  applySwarmWarningOverlay, buildUnifloSystemErrorFallback, detectScreenInlineError, detectScreenSwarmWarning,
  isQuotaOrRateLimitErrorKind, isSameScreenInlineError, pruneAgentKeyStores, syncScreenSwarmWarning,
  type ScreenInlineError, type ScreenSwarmWarning, type UnifloTailError,
} from "./screenErrorDetector.ts";
import { AgyReviewBlockGate } from "./agyReviewBlockGate.ts";
import { resolveHostSubagentSendTarget } from "./antigravityWorkerIdentity.ts";
import { executeSlashCommand } from "./slashCapture.ts";
import type { ScreenLines } from "./hcscreen.ts";
import { CloseTargetError, closeHerdrPane } from "./closeTargets.ts";
import { HerdrApp, LAUNCHERS, NoDesktopApp, checkFolder, collectTerminalIdsFromRoot, createWorktreeFolder, findPrograms, herdrCommandArgs, installedLaunchers, isHerdrWindowClosedError, launcherArgv, resolveSpaceFolder, resumeArgv, shortHome, withProgramPath } from "./create.ts";
import { HerdrAdapter } from "./herdr.ts";
import { DirectServer, directAddrs, type DirectPeer } from "./direct.ts";
import { WebRtcDirectServer } from "./webrtc.ts";
import { PortalManager } from "./portal/index.ts";
import {
  ActionChainValidationError,
  cancelHostActionChain,
  discoverHostActionChainModels,
  probeHostActionChainBackend,
  resolveLocalActionChainApiKey,
  runHostActionChain,
} from "./actionChain/index.ts";
import { extractCommandFromTerminalScreenLine } from "./portal/shims.ts";
import { blocksAutomaticUpgrade, readHostdHandoff, resumeRollback, supersedeTransientFailedWatchdogBlock } from "./hostdWatchdog.ts";
import { installedCoreVersion, ToolUpdateManager, type ToolUpdateDeps } from "./toolUpdate.ts";
import { UnifloAdapter, harnessId, isTodoToolName } from "./uniflo.ts";
import { HOST_FRAME_LIMIT_BYTES as MAX_WS_PAYLOAD_BYTES } from "./unifloStream.ts";
import { parseLoopbackUnifloBind, UnifloDaemonSupervisor } from "./unifloSupervisor.ts";
export { diagnoseSessionUnboundReason, type SessionUnboundReason } from "./sessionReadPolicy.ts";
import { SessionBindBatch, SupersededSessionRead, sessionEventSignature, sessionOwner, type HostStreamMeta } from "./sessionReadPolicy.ts";
import { RpcFailure, SessionReadFailure, SessionRpcReader, readSessionChildrenWithFallback, requireSessionOwner, scopedSessionPage, type SessionTarget } from "./sessionRpc.ts";
import { isTerminalNotFoundUnifloError, type EventsPageResult } from "./unifloEventsResilience.ts";
import { SessionHints, isFdSupportedHarness, type DarwinFdProbeTarget } from "./sessionhint.ts";
import { ProcessStarts } from "./procstart.ts";
import { AgentSessionRestorer, HOST_DEFAULT_MAX_RESUMES_PER_BOOT, MAX_RESTORE_DISMISS_IDS, MAX_RESTORE_ID_LENGTH, extractSessionIdFromArgv, sessionIdFromKey } from "./sessionRestore.ts";
import { wakeEditorReady } from "./restartContinue.ts";
import { buildSessionPageSnapshot, detectSessionPageRewind, type SessionPageSnapshot } from "./sessionRewind.ts";
import { base, cleanTitle, debounce } from "./util.ts";
import { InputWaits } from "./waiting.ts";
import { typeFirstTask, type TypeTaskOptions } from "./firsttask.ts";
import { interactiveAgentPtyArgv, matchesPty, waitingForAgent } from "./agentPty.ts";
import { ChunkedPutManager, FILES_DIR, HC_PUT_MAX_BYTES, checkFiles, isHcPutSizeLimitError, putLocal, putThrough, type CheckedFile } from "./put.ts";
import { emitHostFileReadDiagnostic, emitHostFileTicketDiagnostic } from "./fileTransferDiagnostics.ts";
import { LogBuffer, clipChars, levelOf } from "./logbuf.ts";
import { startHostTelemetry } from "./sysTelemetry.ts";
import { RelayHeartbeatGuard } from "./relayHeartbeatGuard.ts";
import { measureHostStage } from "./hostStages.ts";
import {
  CONFIG_DIR, CONFIG_PATH, isRestoreSettingsPatch, restoreSettings, syncRestoreSettings,
  type HostConfig, type RestoreSettingsPatch, type RestoreSettingsState,
} from "./config.ts";
import { defaultHcBin } from "./platform.ts";
import { FilesError, deleteFileEntry, listFiles, listFolders, readFileSlice, resolveInside, writeFileContent } from "./files.ts";
import { getGitDiff, getGitLog, getGitStatus, gitCheckout, gitCommit, gitDiscard, gitPull, gitPush, gitStage, gitUnstage } from "./git.ts";
import { scanAgentSlashCommands } from "./slash.ts";
import { askAgentBtw } from "./btw.ts";
import { boundedMap, FS_READ_WIDTH } from "./boundedMap.ts";
import { nativeTodoEvent, readAntigravityLatestStepsEvent, readOmpPlan } from "./nativeTodo.ts";
import { buildProcessTrees, inspectAgentProcessDetail, RuntimeSnapshotBudget, TodoProjection } from "./runtime.ts";
import {
  PEER_INTERRUPT_MAX_ROUNDS,
  PEER_INTERRUPT_POLL_INTERVAL_MS,
  PEER_INTERRUPT_SETTLE_POLLS,
  PEER_STEER_POST_SEND_SETTLE_MS,
  PEER_STEER_VERIFY_INTERVAL_MS,
  PEER_STEER_VERIFY_MAX_RETRIES,
  PeerInbox,
  checkPeerText,
  decidePeerDeliveryMode,
  detectBarePeerSlashCommand,
  getHarnessPeerSteerCapability,
  peerRef,
  matchesPeerInstance,
  sameRef,
  type PeerSteerMode,
  type SelfHint,
  resolveExactPeerTarget,
} from "./peers.ts";
import {
  MAX_SPLIT_PANES,
  ONE_PANE,
  SPATIAL_ERROR_CODES,
  SpatialControlError,
  THREAD_READ_DEFAULT_FETCH_LIMIT,
  collectHerdrDocIds,
  decodeThreadPointer,
  encodeThreadPointer,
  extractRebalanceableTabUnits,
  findBoundTabInHerdrDoc,
  formatBudgetedThreadEvents,
  freshNodeId,
  inspectHerdrTabLayout,
  isThreadPointer,
  parseGridSpec,
  parseThreadCursor,
  planEqualAreaGrid,
  rebalanceHerdrTabRoot,
  type EqualAreaGridPlan,
  type SpatialTabLayout,
} from "./spatialLayout.ts";
import { HotRead } from "./hotRead.ts"; import { AdaptiveBackoffScheduler, HOST_SWR_REVISION_WAIT_MS, HOST_SWR_STALE_WINDOW_MS, HOST_USAGE_TTL_FULL_MS, HOST_USAGE_TTL_LITE_MS, HostRpcPerfTracker, setSharedProbePressureReader, sharedHeavyProbeGate } from "./rpcProbeIsolation.ts";
import { CachedModelCatalog, RevisionHotCache } from "./hotReadCache.ts";
import { BoundedUnifloSemaphore, UNIFLO_JSON_WORKER_BYTES } from "./unifloTransport.ts";
import { AdaptiveDebouncer, AgentSnapshotDiffer, FOREGROUND_INTERACTIVE_RPCS, HostLoadController, runBoundedWithYield } from "./hostBackpressure.ts";
import { FILES_READ_HARD_DEADLINE_MS, FileReadDeadlineError, withFileReadDeadline } from "./fileReadBudget.ts";
import { FalseWorkingHysteresis, InlineErrorNoteDedup, shouldPreserveInlineErrorOnRawSigDrift } from "./inlineQuotaGuard.ts";
import { SessionBindDiagDeduper, evaluateSessionUnboundDiag } from "./sessionBindDisambig.ts";
import { binding, ObservedModels, projectModelReadback } from "./observedModels.ts";
import { buildHostScopedQueueId, brandEnv, checkAgentDeliveryTarget, classifyAgentErrorKind, modelSwitchReceipt, type AgentDeliveryTargetFence, type ModelSwitchOutcome } from "@herdr-pocket/protocol";
import { defaultListProcessParents } from "./ports.ts";
import { checkModelComposer } from "./modelComposer.ts";
import { modelCatalogCache, supportsCatalogProbe } from "./modelCatalogCache.ts";
import { observedReceipt } from "./modelSwitchVerifier.ts";
import { verifyPtyModelSwitch } from "./modelCommandTransaction.ts";
import { applyModelSwitch, fromTypedSlash } from "./modelSwitchOrchestrator.ts";
import { idleComposerText } from "./agyIdleComposer.ts";
import { ModelHandoffs } from "./modelHandoffs.ts";
import { buildCreatedHcTerminal, createTrailingRefresher, isDetachedGhostHcTerminal, registerCreatedHcTerminal, shouldRefreshHcOnResolveMiss } from "./hcSpawnRegistration.ts";
import {
  getAgentModels,
  getHarnessModels,
  resolveLauncherModelSelection,
  summarizeLauncherModelsSync,
  validateModelSelection,
} from "./models.ts";
import {
  getAgentUsageReport,
  getHostOAuthQuotas,
  getUsageQuotaRevision,
  getUsageWindowCacheStamp,
  invalidateQuotaSourceCache,
  refreshHostOAuthQuotas,
  refreshProviderQuotaNow,
  registerHostQuotaSyncHook,
  warmOmpQuotasInBackground,
} from "./usage.ts";
import { shouldSkipSessionOfInAgentUsage } from "./usagePerformanceHelpers.ts";
import { AccountRegistryManager } from "./accountRegistry.ts";
import { AccountPoolSyncHostController, isAuthorizedOwnerViewerCaller } from "./accountPoolSyncHost.ts"; import { registerExternalAccountChangeHook } from "./accountVaultAgy.ts"; import { createHostQuotaRecoveryManager, QuotaAccountRecoveryManager } from "./quotaAccountRecovery.ts";
import { scanAgentListeningPorts, stopAgentListeningPort } from "./ports.ts";
import { runPaletteSearch, searchWorkspaceFiles, type PaletteSearchLiveTranscript, type PaletteSearchRoot } from "./paletteSearch.ts";
import { mergeHerdrWorkspacesIntoSpaces, syncCoreAgentsToHerdr, syncSpacesBidirectional } from "./spaceBridge.ts";
import {
  BrowserPluginError, ensureResidentBrowserBridgeDiscovery, getBrowserStatus, getResidentAiBrowserEngine,
  runBrowserAct, runBrowserNet, runBrowserScript, shutdownBrowserPluginCdp, startResidentBrowserBridge,
} from "./browserPlugin.ts";
import {
  ComputerUsePluginError, ensureResidentComputerUseBridgeDiscovery, getComputerUseDevices, getComputerUseStatus,
  getResidentComputerUseEngine, isComputerUseEnabled, isResidentComputerUseBridgeRunning, runComputerUseAct,
  runComputerUseDoctorPlugin, runComputerUseInstall, runComputerUseResume, runComputerUseSetup,
  runComputerUseStop, runComputerUseTakeover, shutdownComputerUsePlugin, startResidentComputerUseBridge,
} from "./computerUsePlugin.ts";
import { discoverOpenCuRuntime, installOpenCuRuntime } from "./computerUseRuntime.ts";
import { setWindowMoveConsent } from "./openCuStatus.ts";
import { startSharedOpenCuAutoUpdater, stopSharedOpenCuAutoUpdater } from "./openCuUpdater.ts";
import { run } from "./util.ts";
import { changedKeys, maybeSyncInstalledSkillForPluginKeys, skillSyncKeys } from "./configcmd.ts";
import { APP_ROOT, stateDir, VERSION, clientConfigPath, findLayout, readClientConfig, setClientConfigValue, type LoadedClientConfig } from "@herdr-pocket/update";
import {
  compareVersions,
  effectiveUpdateChannel,
  getConfigValue,
  isManagedAccountProvider,
  isReleaseEligibleForChannel,
  type ClientConfig,
  type HostTools,
  type LogLevel,
  type ManagedAccountProvider,
  type UpstreamLatest,
} from "@herdr-pocket/protocol";
import { checkUpstream, herdrAppVersion, readUpstreamCache, upstreamCheckEnabled, writeUpstreamCache, type UpstreamCheck, type UpstreamDeps } from "./upstream.ts";

/** The repository version (root package.json), shared with the relay and the app. */
export const HOSTD_VERSION = VERSION;

/** Calls that change something here: logged when they work too. */
const MUTATING = new Set([
  "host.migrateServer", "terminal.closeIfIdle", "workspace.importSpaces", "workspace.undoImport",
  "agent.peerMessage", "agent.operatorMessage", "terminal.send", "session.wake", "terminal.keys",
  "terminal.put", "terminal.putBegin", "terminal.putFinish", "terminal.putAbort", "agent.create",
  "agent.setModel", "agent.ports", "spaces.sync", "space.delete", "terminal.interrupt", "terminal.kill",
  "herdr.command", "herdr.doc.set", "sessions.resume", "restore.resume", "restore.dismiss",
  "restore.settings.set", "subagent.send", "session.rewind", "git.stage", "git.unstage", "git.discard",
  "git.commit", "git.checkout", "git.pull", "git.push", "tools.update", "tools.setAutoUpdate",
  "files.write", "files.delete", "portal.open", "portal.input", "portal.close", "browser.act",
  "browser.run", "cu.act", "cu.takeover", "cu.resume", "cu.stop", "cu.install", "cu.setup",
  "cu.setEnabled", "cu.setWindowMoveConsent", "skill.install", "acp.prompt", "acp.cancel", "actionChain.run", "actionChain.cancel",
  "accounts.capture", "accounts.switch", "accounts.remove", "accounts.rename", "accounts.dedup", "accounts.sync.beginReceive", "accounts.sync.importSealed", "accounts.switchAndRecover", "accounts.recoverStuck", "accounts.policy.set", "accounts.loginStart",
  "assistant.service.register", "assistant.service.restart", "assistant.service.stop",
]);

/** Equal-jitter exponential reconnect backoff preventing thundering-herd storms after relay restarts. */
export function computeJitteredBackoff(
  baseMs: number,
  attempt: number,
  maxMs: number,
  rng: () => number = Math.random,
): number {
  const base = Math.max(50, baseMs);
  const cap = Math.max(base, maxMs);
  const exp = Math.min(cap, base * 2 ** Math.max(0, Math.min(16, Math.floor(attempt))));
  const half = exp / 2;
  const r = rng();
  const clamped = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.round(half + clamped * half);
}

const QUIET_READ_RPCS = new Set(["host.metrics", "portal.frame", "terminal.read", "session.events", "terminal.putChunk"]);
const UPLOAD_RPCS = new Set<RpcMethod>([
  "terminal.put", "terminal.putBegin", "terminal.putChunk", "terminal.putFinish", "terminal.putAbort",
]);
/** Control/execution RPCs whose live in-flight execution genuinely occupies this host (passive open spaces/previews do not). */
const CONTROL_WORK_RPCS = new Set<RpcMethod>([
  "browser.act",
  "browser.run",
  "cu.act",
  "cu.install",
  "cu.setup",
  "actionChain.run",
  "acp.prompt",
  "portal.input",
]);

/** Maximum live PTY terminals allowed on a single host to prevent Cmd+T / RPC fork-bombs. */
export const MAX_CONCURRENT_PTYS = 128;
const MAX_SPACE_FOLDERS_CACHE = 512;

/** Minimum interval between forwarding pure OSC-0/1/2 title-only spinner chunks on raw terminal streams. */
export const OSC_ONLY_TITLE_MIN_INTERVAL_MS = 1_000;

/** Maximum payload size accepted by `terminal.input` RPC (256 KiB). */
const MAX_TERMINAL_INPUT_BYTES = 262_144;
/** Maximum character count accepted by `terminal.send` / `subagent.send` RPC (aligned with 256 KiB input ceiling). */
export const MAX_TERMINAL_SEND_CHARS = 262_144;
/** Maximum number of completed `terminal.input` `inputId` entries retained per agent for retry dedup. */
const MAX_RECENT_TERMINAL_INPUT_IDS = 256;
/** Threshold above which a slow `terminal.input` PTY write emits a perf warning log. */
const SLOW_TERMINAL_INPUT_WARN_MS = 250;
/** Initial sequence number emitted by a newly mounted terminal surface (`++resizeSeqRef.current` from 0). */
const INITIAL_TERMINAL_RESIZE_SEQ = 1;
/** Maximum distinct client caller IDs tracked per agent in `lastTerminalResizeSeq`. */
const MAX_RESIZE_CALLERS_PER_AGENT = 32;
/** Maximum agents tracked concurrently in `lastTerminalResizeSeq` (LRU-bounded across synthetic/exited keys). */
const MAX_RESIZE_TRACKED_AGENTS = MAX_CONCURRENT_PTYS * 2;
/** Maximum length accepted for an optional `surfaceId` scoping multi-pane `terminal.resize` calls. */
const MAX_RESIZE_SURFACE_ID_CHARS = 128;
/** Maximum distinct live events buffered while an HTTP session-rotation page fetch is in flight. */
const MAX_PENDING_ROTATE_LIVE_EVENTS = 2_000;

/**
 * Derives the per-caller watermark key for `terminal.resize` and terminal `stream_subscribe`.
 * When a client supplies `surfaceId`, multi-pane splits on the same device isolate their sequence streams.
 */
function resolveTerminalResizeCallerKey(from: string, params: unknown): string {
  const base = from || "_default";
  const rawSurface = params && typeof params === "object" ? (params as { surfaceId?: unknown }).surfaceId : undefined;
  const surfaceId =
    typeof rawSurface === "string" ? rawSurface.trim().slice(0, MAX_RESIZE_SURFACE_ID_CHARS) : "";
  return surfaceId ? `${base}\0${surfaceId}` : base;
}

/**
 * Decides whether `incoming` should replace `existing` when merging duplicate event IDs across
 * an HTTP session-rotation page and live SSE events buffered during rotation.
 * Finalized events (`!partial`) always beat `partial: true` snapshots so completed messages are never truncated.
 */
function shouldReplaceRotateEvent(existing: ConvEvent, incoming: ConvEvent): boolean {
  if (incoming.partial && !existing.partial) return false;
  if (!incoming.partial && existing.partial) return true;
  if (incoming.truncated && !existing.truncated) return false;
  if (incoming.ts < existing.ts) return false;
  if (incoming.partial && existing.partial && incoming.ts === existing.ts) {
    const incomingLen = "text" in incoming && typeof incoming.text === "string" ? incoming.text.length : 0;
    const existingLen = "text" in existing && typeof existing.text === "string" ? existing.text.length : 0;
    if (incomingLen < existingLen) return false;
  }
  return true;
}

/**
 * Returns true iff `chunk` is non-empty and consists strictly of complete OSC 0/1/2 terminal
 * title sequences (`ESC ] 0|1|2 ; ... (BEL | ESC \)`) with zero visible text, CSI/SGR codes,
 * or unterminated escapes. Used to throttle 12.5 Hz title spinner floods without delaying real output.
 */
export function isPureOscTitleChunk(chunk: Buffer | Uint8Array): boolean {
  const len = chunk.length;
  if (len < 5) return false;
  let i = 0;
  let sequences = 0;
  while (i < len) {
    if (i + 4 >= len) return false;
    if (chunk[i] !== 0x1b || chunk[i + 1] !== 0x5d) return false;
    const code = chunk[i + 2]!;
    if (code !== 0x30 && code !== 0x31 && code !== 0x32) return false;
    if (chunk[i + 3] !== 0x3b) return false;
    i += 4;
    let closed = false;
    while (i < len) {
      const b = chunk[i]!;
      if (b === 0x07) {
        i += 1;
        closed = true;
        break;
      }
      if (b === 0x1b) {
        if (i + 1 < len && chunk[i + 1] === 0x5c) {
          i += 2;
          closed = true;
          break;
        }
        return false;
      }
      i += 1;
    }
    if (!closed) return false;
    sequences += 1;
  }
  return sequences > 0;
}

/** Cooldown per agent key for unresolved session-binding diagnostic notes (avoids log spam). */
export const SESSION_BIND_DIAG_COOLDOWN_MS = 60_000;

/** Formats a daemon console line with an ISO-8601 UTC timestamp prefix matching `dualLogs.ts` `HOST_TS_RE`. */
export function formatHostdLogLine(message: string, now: Date | number = new Date()): string {
  const d = typeof now === "number" ? new Date(now) : now;
  const iso = Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
  return `${iso} [hostd] ${message}`;
}

/**
 * Lower layers throw plain Errors when the thing a call targets is already gone: hc's
 * `agent target term_… not found` for an exited terminal, or the portal manager's
 * `回传窗口不存在或已关闭`. Those are `not_found`, not `internal`: they used to be logged at `error` level
 * on every poll of a stale terminal / every mouse move into a closed window.
 */
const GONE_TARGET_RE = /\bagent target \S+ not found\b|回传窗口不存在或已关闭/;

export function classifyRpcHandlerError(e: unknown): RpcError {
  if (e instanceof RpcFailure) return { code: e.code, message: e.message };
  if (e instanceof FileReadDeadlineError) return { code: "timeout", message: e.message };
  if (e instanceof SupersededSessionRead) return { code: "conflict", message: e.message };
  if (e instanceof AssistantWorkspaceError) return { code: e.code, message: e.message };
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError" || /\btimed\s+out\b/i.test(message))) return { code: "timeout", message };
  if (GONE_TARGET_RE.test(message)) return { code: "not_found", message };
  return { code: "internal", message };
}

const UNSAFE_LAUNCHER_ID_RE = /[\x00-\x1f\x7f;|&$`<>(){}\\'"\r\n]/;

type Handler<M extends RpcMethod> = (params: RpcMethods[M]["params"], from: string) => Promise<RpcMethods[M]["result"]>;

const TOOL_VERSION_TIMEOUT_MS = 5_000; // Bound each local CLI probe independently of the release server.
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function pickNewerSemver(...candidates: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().replace(/^v/i, "");
    if (!SEMVER_RE.test(clean)) continue;
    if (!best || compareVersions(clean, best) > 0) best = clean;
  }
  return best;
}

interface ToolProbes extends UpstreamDeps {
  cachePath?: string;
  appVersion?: () => Promise<string | undefined>;
  hcDisk?: () => Promise<string | undefined>;
  localOnly?: boolean;
}

export interface HostOptions {
  /** Absent unless the terminal owner implements an atomic conditional close. */
  guardedIdleClose?: GuardedTerminalBackend;
  config: HostConfig;
  /** Optional isolated release sources and version readers for embedded connections. */
  reconnectProbe?: ToolProbes;
  /** The pairing file backing this host, when embedded with a separate configuration. */
  configPath?: string;
  /** Device ids allowed to drive this computer. Empty = every paired device. */
  allow?: string[];
  readOnly?: boolean;
  /** Override path for crash/reboot session restore state (used by tests); `allowRealLocalServices` opts out of test sandboxing. */
  restoreStatePath?: string; allowRealLocalServices?: boolean;
  /** Auto-start & supervise local `uniflo daemon` when binary is installed (defaults on outside tests/readOnly). */
  autoStartUniflo?: boolean;
  /** Publish the loopback direct bootstrap here (the daemon: `~/.config/herdr-pocket/hostd-direct.json`). */
  directBootstrapPath?: string | null;
  /** Enable managed (non-git-checkout) co-upgrade when Relay announces a newer release. */
  autoUpgrade?: boolean;
  /** The daemon supplies its jittered release scheduler. Embedded callers may coordinate their own rollout. */
  waitForAutoUpgrade?: () => Promise<void>;
  /** Override managed-install detection (defaults to `findLayout()`). */
  isManagedInstall?: () => boolean;
  /** Override hostd self-update hook (forwarded to `ToolUpdateManager`). */
  updateHostd?: ToolUpdateDeps["updateHostd"];
  /** Override settle delay (ms) between `hc.send` and active-steer chord (`alt+m`) in peer steering (tests set `0`). */
  peerSteerSettleMs?: number;
  /** Override poll interval (ms) between screen-verified steer-drain retries (tests set `0`). */
  peerSteerVerifyIntervalMs?: number;
  /** Override poll interval (ms) while awaiting interrupt unwind before delivery (tests set `0`). */
  peerInterruptPollMs?: number;
  /** Invoked when a confirmed competing live local `hostd` replaces this daemon so CLI can exit cleanly. */
  onReplaced?: (info: ReplacedEventInfo) => void;
  /** Test hooks for deterministic polite `4000 (replaced)` recovery timing & PID probing. */
  replacedRecoveryDelaysMs?: readonly number[];
  replacedStableResetMs?: number;
  isPidAlive?: (pid: number) => boolean;
  log?: (msg: string) => void;
}

/** Base64 encoding consumes the view synchronously. Do not copy its backing image first. */
function portalBase64(bytes: Uint8Array): string {
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.toString("base64");
}

function isExitedToShell(a: Agent): boolean {
  return Boolean((a as Agent & { exitedToShell?: boolean }).exitedToShell);
}

interface WakeBinding {
  agent: Agent;
  terminal: HcTerminal;
}

interface CodexScreenHint {
  signature: string;
  retryAt: number;
  sessionKey?: string;
  pending?: Promise<void>;
}

import { PostSwitchModelRechecker, RECENT_SEND_RESCAN_WINDOW_MS } from "./postSwitchModelRecheck.ts";

const MODEL_FOOTER_LINES = 6; // status footer, never the terminal scrollback
const RUNTIME_REFRESH_MS = 15_000; // share the port discovery cadence
const TODO_HISTORY_FETCH_LIMIT = 300; // largest events page accepted by the adapter
const TODO_HISTORY_BACKFILL_MAX_PAGES = 8; // bound recovery of plans older than the current page
const TODO_BACKFILL_MAX_CONCURRENT = 2; // cap background history crawls so scroll-up stays fast
/** Interactive `agent.runtime` RPC caps history backfill to 1 extra page so zero-todo sessions return promptly. */
const TODO_INTERACTIVE_BACKFILL_MAX_PAGES = 1;
const READ_RPC_WARN_THRESHOLD_MS = 1_000;
/** `webrtc.offer` legitimately gathers ICE candidates up to `WEBRTC_GATHER_BUDGET_MS` (1500ms). */
const WEBRTC_OFFER_WARN_THRESHOLD_MS = WEBRTC_GATHER_BUDGET_MS + 1_000;
const PEER_QUEUE_LIMIT = 16; // bounded steering work per targeted terminal
const MODEL_READ_TTL_MS = 10_000; // invalidated on switches/observed changes
const MAX_CODEX_SCREEN_PROBES = 4;
/** Scrollback lines fetched when probing Codex footer + dialogue anchors (covers inline blank viewport padding). */
const CODEX_SCREEN_HISTORY_LINES = 120;
/** Cooldown between background Codex screen-hint retries while an agent remains unbound. */
const CODEX_SCREEN_RETRY_COOLDOWN_MS = 5_000;
/** Fallback Uniflo tail event count checked when a Codex rollout file is unavailable locally. */
const CODEX_DISAMBIG_UNIFLO_TAIL_LIMIT = 24;

/**
 * Runs on each computer: publishes its herdr agents to the relay and answers
 * rpc calls from phones and other computers.
 */
const HERDR_WINDOW_CLOSED_BACKOFF_MS = 15_000;
const HERDR_WORKSPACES_REFRESH_TTL_MS = 5_000;
const APP_SPACES_READ_TTL_MS = 4_000;
const AGENT_COMMANDS_READ_TTL_MS = 60_000;
const SESSION_CHILDREN_READ_TTL_MS = 5_000;
/** Stale-if-error window (ms) for `session.children` fallback on transient Uniflo timeout. */
const SESSION_CHILDREN_STALE_FALLBACK_MS = 60_000;

export class Host {
  hc = new HcAdapter();
  herdr = new HerdrAdapter();
  uniflo = new UnifloAdapter();
  private readonly metrics = new HostMetricsSampler();
  private hostUsageCache = new Map<HostUsageWindow, { at: number; result: HostUsageResult }>();
  private hostUsageInflight = new Map<HostUsageWindow, Promise<HostUsageResult>>();

  private resolvePeerSender(
    senderKey: string,
    localId?: string,
  ): { ref: PeerAgentRef; alias?: string } | undefined {
    const cleanKey = senderKey.trim();
    const cleanLocal = (localId ?? cleanKey.split(":").at(-1) ?? "").trim();
    if (!cleanKey && !cleanLocal) return undefined;
    const hit = this.agents.find(
      (a) =>
        !a.isShell &&
        !a.exitedToShell &&
        (a.key === cleanKey || (cleanLocal !== "" && a.localId === cleanLocal)),
    );
    if (hit) return { ref: peerRef(hit), alias: hit.name || hit.title || hit.localId };
    return {
      ref: { agent: resolveHcSenderAgentKey(cleanLocal || cleanKey, this.deviceId) },
      alias: cleanLocal || cleanKey,
    };
  }
  /** Session ids running agents name themselves (Claude Code registry, `--resume <id>`). */
  sessionHints = new SessionHints(undefined, {
    fdMissTtlMs: 350, onLocalHintsChanged: () => { if (!this.stopped) this.publish(); },
  });
  /** When each foreground program started: a terminal outlives its programs (see procstart.ts). */
  procStarts = new ProcessStarts(() => this.publish());
  app = new HerdrApp();
  btwAsk = askAgentBtw;
  private launchersCache: { at: number; list: ReturnType<typeof installedLaunchers> } | null = null;
  // Built-ins need no executable discovery. Keep the last successful snapshot through refreshes.
  private launcherSnapshot: Awaited<ReturnType<typeof installedLaunchers>> = LAUNCHERS
    .filter(l => !l.argv.length).map(({ argv: _argv, ...option }) => option);
  private observedLauncherProbe?: ReturnType<typeof installedLaunchers>;
  /** Installed programs, re-checked every 10 minutes so a newly installed agent shows up without a restart. */
  private get launchers(): ReturnType<typeof installedLaunchers> {
    if (!this.launchersCache || Date.now() - this.launchersCache.at > 10 * 60_000) {
      const list = installedLaunchers({ enrichModelCache: summarizeLauncherModelsSync });
      this.launchersCache = { at: Date.now(), list };
    }
    const { list } = this.launchersCache;
    if (this.observedLauncherProbe !== list) {
      this.observedLauncherProbe = list;
      void list.then(
        options => { if (this.launchersCache?.list === list) this.launcherSnapshot = options; },
        () => { if (this.launchersCache?.list === list) this.launchersCache = null; },
      );
    }
    return this.launchersCache.list;
  }
  sources: AgentSource[] = [];
  agents: Agent[] = [];
  deviceId = "";

  /** Everything the relay knows (all devices, all hosts' agents). */
  devices = new Map<string, Device>();
  remoteAgents = new Map<string, Agent[]>();

  private ws: WebSocket | null = null; private migratingServer = false; private welcomeWaiter: WelcomeWaiter | null = null;
  private welcomedSocket: WebSocket | null = null;
  private relaySupportsBinaryPortal = false;
  private calls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private callSeq = 0;
  private streamStops = new Map<string, () => void>();
  private streamMeta = new Map<string, HostStreamMeta>();
  /** Streams opened over a direct link answer there, not through the relay. */
  private streamReply = new Map<string, (f: ClientFrame) => void>();
  private streamReplyBinary = new Map<string, { send: (bytes: Uint8Array) => void; wireId: string; coalescing?: boolean }>();
  private streamPeerBufferedBytes = new Map<string, () => number>();
  private streamSentPortalFrame = new Set<string>();
  private agentPortsByKey = new Map<string, AgentListeningPort[]>();
  private agentPortsSig = "";
  private portsTimer: NodeJS.Timeout | null = null;
  private portsDebounceTimer: NodeJS.Timeout | null = null;
  private lastTerminalPidSig = "";
  private portsInFlight = false;
  private portsRefreshQueued = false;
  /** Phones connected straight to this computer (see direct.ts). */
  direct: DirectServer;
  webrtc: WebRtcDirectServer;
  portal: PortalManager;
  chunkedPut: ChunkedPutManager;
  // A session only covers the interval between begin and finish. Track the RPC
  // through the final hc handoff, local copy and cleanup, including one-shot puts.
  private activeUploadRpcs = 0;
  private activeControlRpcs = 0;
  private activeControlRpcMethods = new Map<string, number>();
  toolUpdater: ToolUpdateManager;
  sessionRestorer: AgentSessionRestorer;
  private accountRegistryInstance: AccountRegistryManager | null = null; private quotaRecoveryInstance: QuotaAccountRecoveryManager | null = null; private accountPoolSyncInstance: AccountPoolSyncHostController | null = null;
  private getAccountRegistry(): AccountRegistryManager {
    if (!this.accountRegistryInstance) {
      this.accountRegistryInstance = new AccountRegistryManager({
        vaultRoot: join(stateDir(), "account-vault"),
        onProviderSwitched: (provider) => invalidateQuotaSourceCache(provider),
        hostId: () => this.deviceId || undefined,
        hostName: () => this.opts.config.name || hostname() || undefined,
      });
      if (!process.env.NODE_TEST_CONTEXT) {
        registerHostQuotaSyncHook((source, bars, meta) => {
          const provider: ManagedAccountProvider | null = source === "claude" ? "claude" : source === "codex" ? "codex" : source === "agy" ? "google" : null;
          if (provider) this.accountRegistryInstance?.syncActiveQuotaBars(provider, bars, meta);
        });
        registerExternalAccountChangeHook((p) => { void this.accountRegistryInstance?.syncExternalCredentialChange(p); });
      }
    }
    return this.accountRegistryInstance;
  }
  private getQuotaRecovery(): QuotaAccountRecoveryManager { return (this.quotaRecoveryInstance ??= createHostQuotaRecoveryManager({ registry: this.getAccountRegistry(), vaultRoot: join(stateDir(), "account-vault"), hostId: () => this.deviceId || undefined, hc: this.hc, uniflo: this.uniflo, listAgents: () => this.collect(), hasInlineQuotaError: (k) => { const e = this.inlineQuotaErrorByAgent.get(k); return Boolean(e && isQuotaOrRateLimitErrorKind(e.error.kind)); }, clearInlineQuotaError: (k) => { this.inlineQuotaErrorByAgent.delete(k); this.inlineErrorNotedByAgent.clear(k); }, getProgramStartedAt: (a, t) => (a.programPid ? this.procStarts.get(a.programPid) : undefined) ?? t?.created_ms, wrapShellCommand: (addr, cmd, shell, term) => this.sessionBindings.resume(addr, cmd, this.hrpEnabled, shell, term), refreshProviderQuota: (p) => refreshProviderQuotaNow(p).then(() => undefined), onAutoSwitchNotice: (r) => this.note("info", "accounts.auto_switch", r.summaryText, { provider: r.provider, activeAccountId: r.activeAccountId }) })); }
  private getAccountPoolSync(): AccountPoolSyncHostController { return (this.accountPoolSyncInstance ??= new AccountPoolSyncHostController({ registry: this.getAccountRegistry(), hostId: () => this.deviceId || this.opts.config.name || hostname() || "local-host", isOwnerCaller: (from) => isAuthorizedOwnerViewerCaller(from, { hostDeviceId: this.deviceId || undefined, getDeviceKind: (id) => this.devices.get(id)?.kind }) })); }
  private waking = new Map<string, { initial: Agent; promise: Promise<WakeBinding> }>();
  // The requester knows the pre-launch address/session. Local reply authorization still requires the new PID.
  private peerWakeRecipients = new Map<string, PeerAgentRef>();
  private acpRunner = new AcpAssistantRunner({
    onSessionsChange: (sessions) => this.persistAcpSessions(sessions),
    onResumeFailure: info => this.note("warn", "acp.resume", "本地会话恢复未通过", info),
  });
  private acpSessionsFilePath(): string {
    return join(stateDir(), "acp-sessions.json");
  }
  private persistAcpSessions(sessions: readonly AcpSavedSession[] = this.acpRunner.snapshotSessions()): void {
    if (process.env.NODE_TEST_CONTEXT) return;
    try {
      persistAcpSavedSessions(this.acpSessionsFilePath(), sessions);
    } catch {
      // Best-effort persistence must never crash the host daemon.
    }
  }
  private ensureAssistantHome(): string {
    const dir = resolveAssistantHome();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    } catch {
      return homedir();
    }
  }
  /**
   * Silently gathers recent local session history + live non-shell agents to rank ready
   * onboarding engines by familiarity. Bounded by `SILENT_USAGE_SAMPLE_TIMEOUT_MS` so
   * discovery never blocks when local history indexing is offline.
   */
  private async collectSilentEngineUsageSamples(): Promise<OnboardingUsageSample[]> {
    const samples: OnboardingUsageSample[] = [];
    for (const agent of this.agents) {
      if (!agent || agent.isShell || agent.exitedToShell) continue;
      if (agent.harness?.trim()) {
        samples.push({ harness: agent.harness, updatedAt: agent.updatedAt });
      }
    }
    if (!this.sources.includes("uniflo")) return samples;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const historyPromise = this.uniflo.list(undefined, SILENT_USAGE_SAMPLE_LIMIT).catch(() => []);
      const timeoutPromise = new Promise<never[]>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout([]), SILENT_USAGE_SAMPLE_TIMEOUT_MS);
        timer.unref?.();
      });
      const recent = await Promise.race([historyPromise, timeoutPromise]);
      for (const session of recent) {
        if (session?.harness?.trim()) {
          samples.push({ harness: session.harness, updatedAt: session.updatedAt });
        }
      }
    } catch {
      // Best-effort silent signal only.
    } finally {
      if (timer) clearTimeout(timer);
    }
    return samples;
  }
  unifloSupervisor: UnifloDaemonSupervisor;
  private sendQueues = new Map<
    string,
    Array<{ id: string; text: string; enter: boolean; delivery?: "auto" | "steer"; expectedTarget?: AgentDeliveryTargetFence; run?: () => Promise<void> }>
  >();
  private queueSeq = 0;
  private subscreenByAgent = new Map<string, "viewer" | "pager">();
  /** Tracks clean slash-command session clears (`/clear`, `/new`, `/reset`, `/fresh`) per agent. */
  private sessionClearedByAgent = new Map<string, { at: number; prevSessionKey?: string; command?: string; pid?: number }>();
  /** Tracks last `terminal.send` / `terminal.input` timestamp per agent so idle screen scans stay quiet. */
  private lastSendAtByAgent = new Map<string, number>();
  /** Tracks recent `cd` targets sent to shell panes so 2-step `cd` then `codex`/`claude`/`gemini` pre-trusts before hc cwd polls. */
  private shellCwdHints = new Map<string, { cwd: string; prevCwd?: string; observedTerminalCwd?: string }>();
  private static readonly MAX_SHELL_CWD_HINTS = 256;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private replacedRecovery = new ReplacedRecoveryTracker();
  private resetRefreshTimers = new Set<NodeJS.Timeout>();
  private settingsFileStat: ReturnType<Host["statSettingsFile"]> | null = null;
  /** Keys whose raw `hc` non-error `"blocked"` state was verified against live screen as idle/finished. */
  private falseReviewBlockedByAgent = new Map<string, string>();
  private staleBlockedResumedByAgent = new StaleBlockedResumeTracker();
  /** Verification gate preventing unverified Antigravity `Approve plan` blocks from flashing before screen scan. */
  private agyReviewBlockGate = new AgyReviewBlockGate();
  /** Keys whose raw `hc` `antigravity` "working" state was verified against live screen as idle/finished (background tasks only). */
  private falseWorkingByAgent = new Map<string, string>();
  /** Idle-epoch telemetry latch with frame-count hysteresis so `hc.false_working` never spams on TUI repaint flicker. */
  private falseWorkingNotedByAgent = new FalseWorkingHysteresis();
  private inlineErrorNotedByAgent = new InlineErrorNoteDedup();
  private darwinFdRefreshInFlight: Promise<boolean> | null = null;
  private darwinFdRefreshPending: { agents: readonly Agent[]; force: boolean } | null = null;
  private sessionDropGrace = new SessionDropGraceTracker();
  private sessionReads = new SessionRpcReader({
    target: (agent, sub) => this.sessionTarget(agent, sub),
    current: a => this.resolve(a.key),
    revision: key => this.uniflo.sessionRevision(key), isLive: () => this.uniflo.live, projectionRevision: () => this.peerProjectionRev,
    read: (key, limit, before, opts) => this.readSessionPage(key, limit, before, opts),
    observe: (agent, events) => {
      this.runtimeDemand.add(binding(agent));
      const todo = this.todoFor(agent);
      let changed = false;
      for (const event of events) if (todo?.observe(event)) changed = true;
      if (changed) this.publish();
    },
    project: (e, owner) => this.peerTimeline.projectMany(e, owner ? peerRef(owner) : undefined, (k, id) => this.resolvePeerSender(k, id)),
    missing: target => this.dropMissingSession(target),
  });
  private runtimeViewReads = new HotRead<ReturnType<Host["runtimeView"]>>(0);
  private unboundBindEscalator = new UnboundAgentBindEscalator(() => { void this.probeUnboundAgentsNow(); });
  /**
   * Monotonic foreground-activity generation per agent incremented on same-session live events
   * (`turn_start` / `user_message` / `reasoning` / `tool_call` / `tool_result` / `turn_end`) and
   * outbound prompt sends. Rejects late-arriving stale screen scans from demoting fresh work.
   */
  private liveForegroundGenByAgent = new Map<string, number>();
  /**
   * Structural same-session foreground-turn state: active from `turn_start`/`user_message`/
   * `reasoning`/`tool_call`/`tool_result` until `turn_end` or raw non-working transition.
   */
  private foregroundTurnActiveByAgent = new Map<string, { sessionKey: string; openToolCallIds: Set<string> }>();
  /** Screen-verified active interactive prompt (Ask menu / approval / auth) bound to its CAS raw state signature. */
  private activeInteractionByAgent = new Map<string, { rawSig: string; interaction: AgentInteraction }>();
  /** Screen-verified active inline runtime error (`quota`/`rate_limit`/`credits`/`network`/`auth`/`provider`/`error`). */
  private readonly inlineQuotaRecovery = new InlineQuotaRecovery(); readonly transientAutoResume = new TransientAutoResumeEngine({ enabled: () => !this.opts.readOnly && this.restorePolicy().autoResume, getAgent: (k) => this.agents.find((a) => a.key === k), readSessionEvents: async (s, limit) => (this.sources.includes("uniflo") ? (await this.uniflo.events(s, limit, undefined, { priority: "background" })).events : []), hasQueuedSend: (k) => this.sendQueues.has(k), sendResumePrompt: (a, text) => { if (this.stopped || this.opts.readOnly || !this.sources.includes(a.source)) return; this.lastSendAtByAgent.set(a.key, Date.now()); this.inlineQuotaErrorByAgent.delete(a.key); this.unifloTailErrorByAgent.delete(a.key); this.enqueueSend(a, text, true, "auto", { deviceId: this.deviceId, ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}), ...(a.programPid ? { programPid: a.programPid } : {}), requireAgent: true }); }, log: (lvl, msg, data) => this.note(lvl, "auto_resume.transient", msg, data) });
  private inlineQuotaErrorByAgent = new Map<string, { rawSig: string; error: ScreenInlineError }>();
  private screenSwarmWarningByAgent = new Map<string, ScreenSwarmWarning>();
  private unifloTailErrorByAgent = new Map<string, UnifloTailError>();
  /** Live structured question tool calls observed from Uniflo, promoting Chat UI before screen scan catches up. */
  private readonly liveQuestionToolByAgent = new LiveQuestions();
  /** Tracks last observed raw `hc` status transition per agent so agents that transition to `idle` get scanned for Ask menus. */
  private lastRawStatusByAgent = new Map<string, { status: AgentStatus; changedAt: number; transitioned?: boolean }>();
  /** Prevents repeated immediate scans on already-settled idle signatures while allowing cold-start rescan until composer settles. */
  private scannedIdleSigByAgent = new Map<string, { sig: string; settled: boolean; at: number }>();
  /** Native `herdr` TUI agents whose current `"done"` state has been marked seen via `agent.seen`. */
  private herdrSeenDoneKeys = new Set<string>();
  /**
   * Non-working sessions quietly restored in the background after crash/reboot.
   * Suppressed from raising "needs attention" / "completed" popups until the user explicitly interacts with them.
   */
  private quietRestoredByAddr = new Map<string, { harness: string; syncedSeenTurn?: number }>();
  /** Short-lived cache when desktop Herdr window is closed so repeated creates skip redundant IPC failures. */
  private herdrWindowClosedUntil = 0;
  private lastHerdrWorkspacesAt = 0;
  private postCreateRefresher = createTrailingRefresher(() => Promise.all([this.hc.list(), this.refreshNames()]).then(() => { this.publishNow(); }));
  private stopped = false;
  private reconnectAttempt = 0;
  /** How often the relay link is pinged; 2 consecutive unanswered pings drop the link cleanly. */
  heartbeatMs = 30_000;
  private loadCtrl = new HostLoadController();
  private snapshotDiffer = new AgentSnapshotDiffer();
  private log: (msg: string) => void;
  private logOut: (msg: string) => void;
  private opts: HostOptions;
  private publishDebouncer = new AdaptiveDebouncer(() => this.publishNow(), () => this.loadCtrl.publishDebounceMs());
  private publish = () => this.publishDebouncer.schedule();
  /** Space and tab names from the desktop app; the last good copy is kept while its window is closed. */
  private names: AppNames | undefined;
  private namesSig = "";
  private namesInFlight: Promise<void> | null = null;
  private namesScheduler = new AdaptiveBackoffScheduler({ shouldDefer: () => this.loadCtrl.shouldDeferBackground("names"), run: async () => { const prev = this.namesSig; await this.refreshNames(); return this.namesSig !== prev; } });
  private rpcPerf = new HostRpcPerfTracker({ emitSlow: (msg, data) => this.note("warn", "perf.host_rpc", msg, data) });
  /** Resolved space folders cached from `spaces.list` so empty `agent.create` folder inherits live cwd. */
  private spaceFolders = new Map<string, string>();
  /** Set once the user explicitly deletes `~` so empty/bare-shell default `~` stays suppressed. */
  private dismissedDefaultHomeSpace = false;
  private peerTimeline = new PeerTimeline(); private peerProjectionRev = 0;
  private deliverables = new DeliverablesRegistry({ excludeRoots: [dirname(clientConfigPath()), stateDir()] });
  private peerInbox = new PeerInbox();
  private modelHandoffs = new ModelHandoffs();
  private sessionBindings = new SessionBindings(MAX_CONCURRENT_PTYS, { onChange: (entries) => { if (!process.env.NODE_TEST_CONTEXT) { try { savePersistedLaunches(join(stateDir(), "hrp-launches.json"), entries); } catch {} } } });
  private herdrDocCoalescer = new HerdrDocCoalescer<HerdrDoc>();
  private get hrpEnabled(): boolean { return canSyncSkillSettings(this.settings) && this.settings.config.experimental?.hrpAutoCollab !== false; }
  private peerSentTargetById = new Map<string, string>();
  private spatialReceipts = new Map<string, { fingerprint: string; stage: "spawning" | "committed"; createdTerminals: Array<{ terminalId: string; paneId: string; harness: string }>; receipt?: Record<string, unknown> }>();
  private selfByKey = new Map<string, Agent>();
  private selfByLocal = new Map<string, Agent | null>();
  private observedModels = new ObservedModels();
  private postSwitchModelRechecks = new PostSwitchModelRechecker({ isStopped: () => this.stopped, resolve: (k) => this.resolve(k), readModelText: (a) => this.readModelText(a), observedModels: this.observedModels, onObserved: (a) => { this.modelReads.drop(this.modelReadKey(a)); this.publishNow(); } });
  // Match one normal screen scan. Selection changes explicitly invalidate rather than waiting for TTL.
  private modelReads = new HotRead<AgentModelsResult>(MODEL_READ_TTL_MS, { swr: { staleMaxAgeMs: HOST_SWR_STALE_WINDOW_MS } }); private hotModelCatalog = new CachedModelCatalog(modelCatalogCache);
  private appSpacesReads = new HotRead<Awaited<ReturnType<HerdrApp["spaces"]>>>(APP_SPACES_READ_TTL_MS, { swr: { staleMaxAgeMs: HOST_SWR_STALE_WINDOW_MS, allowAnyKeyStale: true, waitMs: () => (this.loadCtrl.pressure === "normal" ? HOST_SWR_REVISION_WAIT_MS : 0) } });
  private usageReads = new RevisionHotCache<Awaited<ReturnType<typeof getAgentUsageReport>>>();
  private agyVersions = new HotRead<string | undefined>(10 * 60_000);
  private agyVersion(a: Agent) {
    if (normalizeSwitchHarness(a.harness) !== "antigravity" || a.source !== "hc" || !a.programPid) return undefined;
    const foreground = this.hc.terminals.get(a.localId)?.foreground;
    if (foreground?.pid !== a.programPid || !/(?:^|[\\/])agy(?:\.exe)?$/i.test(foreground.name ?? "")) return undefined;
    const binKey = (foreground.name ?? "agy").trim().toLowerCase() || "agy";
    return this.agyVersions.get(binKey, async () => {
      const version = await run("agy", ["--version"], { timeoutMs: 5000 }).catch(() => "");
      return version.trim().match(/^(?:agy\s+)?(\d+\.\d+\.\d+)$/)?.[1];
    });
  }
  private commandsReads = new HotRead<Awaited<ReturnType<typeof scanAgentSlashCommands>>>(AGENT_COMMANDS_READ_TTL_MS, { swr: { staleMaxAgeMs: HOST_SWR_STALE_WINDOW_MS } });
  private childrenReads = new RevisionHotCache<{ sessions: Awaited<ReturnType<UnifloAdapter["children"]>> }>();
  private appSpacesKey(): string {
    if (this.hc.terminals.size === 0) return "empty";
    return [...this.hc.terminals.entries()]
      .map(([k, t]) => `${k}:${t.cwd ?? ""}:${t.labels?.["herdr.space"] ?? ""}:${t.labels?.["herdr.tab"] ?? ""}`)
      .sort()
      .join("|");
  }
  private modelEventPos = new Map<string, number>();
  private turnModelEventPos = new Map<string, number>();
  private processReads = new HotRead<Awaited<ReturnType<typeof defaultListProcessParents>>>(5_000); // coalesce inspector refreshes
  private processViews = new Map<string, { identity: string; processes: AgentProcessInfo[] }>();
  private todos = new Map<string, TodoProjection>();
  private emptyTodoHistory = new WeakMap<TodoProjection, symbol>();
  private interactiveEmptyTodoSig = new WeakMap<TodoProjection, string>();
  private runtimeReads = new HotRead<void>(RUNTIME_REFRESH_MS); // fall back to polling at the ports refresh cadence
  private modelReadKey(a: Agent) { return JSON.stringify([binding(a), a.model, a.thinkingLevel]); }
  private todoFor(a: Agent) {
    if (!a.sessionKey) return;
    let t = this.todos.get(a.sessionKey);
    if (!t) { t = new TodoProjection(a.sessionKey, a.harness); this.todos.set(a.sessionKey, t); }
    return t;
  }
  private processProjection = new HotRead<void>(MODEL_READ_TTL_MS);
  private snapshotBudget = new RuntimeSnapshotBudget();
  private runtimeDemand = new Set<string>(); // one entry per active binding, pruned when it disappears
  private backgroundRuntimeBusy = false;
  private readonly bgRpcSem = new BoundedUnifloSemaphore(4);
  private async withBgRpc<T>(fn: () => Promise<T>, priority: "high" | "normal" = "normal"): Promise<T> { const rel = await this.bgRpcSem.acquire(new AbortController().signal, priority); try { return await fn(); } finally { rel(); } }
  private todoBackfillActive = 0;
  private todoBackfillWaiters: Array<() => void> = [];
  private async runWithTodoBackfillSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.todoBackfillActive >= TODO_BACKFILL_MAX_CONCURRENT) {
      await new Promise<void>((resolve) => {
        this.todoBackfillWaiters.push(resolve);
      });
    }
    this.todoBackfillActive += 1;
    try {
      return await fn();
    } finally {
      this.todoBackfillActive -= 1;
      const next = this.todoBackfillWaiters.shift();
      if (next) next();
    }
  }
  private readProcessTable = (targetPid?: number, foregroundPid?: number) => targetPid
    ? defaultListProcessParents(process.platform, { targetPid, foregroundPid }) : this.processReads.get("processes", defaultListProcessParents);
  private async refreshProcessViews() {
    const agents = this.agents;
    const roots = agents.filter(a => a.programPid && !a.isShell && !a.exitedToShell);
    if (!roots.length) return;
    return this.processProjection.get(JSON.stringify(roots.map(binding)), async () => {
      const trees = buildProcessTrees(agents, await this.readProcessTable());
      const current = new Map(this.agents.map(a => [a.key, binding(a)]));
      for (const a of roots) {
        const processes = trees.get(a.key), identity = binding(a);
        if (current.get(a.key) !== identity) continue;
        if (processes) this.processViews.set(a.key, { identity, processes });
        else this.processViews.delete(a.key);
      }
    });
  }
  private async backfillTodos(
    todo: TodoProjection,
    head: ConvEvent[],
    cursor: string,
    native?: ConvEvent,
    maxPages = TODO_HISTORY_BACKFILL_MAX_PAGES,
  ) {
    const { session, harness, generation } = todo;
    const isFullScan = maxPages >= TODO_HISTORY_BACKFILL_MAX_PAGES;
    const token =
      native || !isFullScan ? undefined : await this.uniflo.historyToken?.(session, TODO_HISTORY_FETCH_LIMIT, head);
    if (token && this.emptyTodoHistory.get(todo) === token) return;

    // A tool result can complete a TaskCreate on an older page. Keep it until
    // then, but never retain whole message bodies or replay unrelated pages.
    const perTurn = isAntigravityHarness(harness);
    const relevant = (ev: ConvEvent) => ev.kind === "tool_result" ||
      (ev.kind === "tool_call" && isTodoToolName(ev.name)) ||
      (perTurn && (ev.kind === "user_message" || ev.kind === "system"));
    const tail = head.filter(relevant);
    const pages: ConvEvent[][] = [];
    const visited = new Set<string>();
    let reusable = head.length > 0 && !head.some(ev => ev.partial || ev.session !== session);
    let best: TodoProjection | undefined;
    await this.runWithTodoBackfillSlot(async () => {
      for (let step = 0; step < maxPages; ++step) {
        if (this.stopped || this.todos.get(session) !== todo || todo.generation !== generation || todo.hasTurnBoundary()) return;
        visited.add(cursor);
        const older = await this.uniflo.events(session, TODO_HISTORY_FETCH_LIMIT, cursor, { priority: "background" }).catch(() => undefined);
        // A live update, a turn boundary or a replacement session owns the newer state.
        if (this.stopped || this.todos.get(session) !== todo || todo.generation !== generation || todo.hasTurnBoundary()) return;
        if (!older?.events.length) {
          reusable = false;
          break;
        }
        const candidates = older.events.filter(relevant);
        if (candidates.length) pages.push(candidates);
        const addsState = candidates.some(ev => ev.kind !== "tool_result");
        if (addsState || older.events.some(ev => ev.partial || ev.session !== session)) reusable = false;
        if (addsState || (!best && (tail.length || native))) {
          const probe = new TodoProjection(session, harness);
          for (let i = pages.length - 1; i >= 0; --i) {
            for (const ev of pages[i]!) probe.observe(ev);
          }
          for (const ev of tail) probe.observe(ev);
          if (native) probe.observe(native);
          best = probe;
          if (probe.hasFullSnapshot() || probe.hasTurnBoundary()) break;
        }
        if (!older.more) break;
        if (!older.nextBefore || visited.has(older.nextBefore)) {
          reusable = false;
          break;
        }
        cursor = older.nextBefore;
      }
      if (reusable && token) this.emptyTodoHistory.set(todo, token);
      if (best && (best.list || best.hasTurnBoundary())) todo.adoptFrom(best);
    });
  }
  private readTodos(a: Agent, opts?: { interactive?: boolean }) {
    const interactive = Boolean(opts?.interactive);
    const readKey = interactive ? `${binding(a)}:interactive` : binding(a);
    return this.runtimeReads.get(readKey, async () => {
      const todo = this.todoFor(a);
      if (!todo || !a.sessionKey) return;
      const canUseUniflo = this.sources.includes("uniflo");
      const [page, native] = await Promise.all([
        canUseUniflo
          ? this.uniflo.events(a.sessionKey, TODO_HISTORY_FETCH_LIMIT, undefined, { priority: "background" }).catch(() => undefined)
          : undefined,
        /^(?:omp|pi):/.test(a.sessionKey)
          ? this.uniflo.sessionSourcePath(a.sessionKey).then((path) => readOmpPlan(a.sessionKey!, path)).catch(() => undefined)
          : nativeTodoEvent(a.sessionKey),
      ]);
      const pageEvents = page?.events ?? [];
      for (const ev of pageEvents) todo.observe(ev);
      if (native) todo.observe(native);
      const isAgySession = /^(?:antigravity|agy):/.test(a.sessionKey);
      const latestEv = pageEvents.at(-1);
      const headSig = `${todo.generation}|${latestEv?.id ?? ""}|${latestEv?.pos ?? ""}|${page?.nextBefore ?? ""}|${pageEvents.length}`;
      const skipInteractiveEmpty =
        interactive &&
        !native &&
        !todo.list &&
        pageEvents.length > 0 &&
        !pageEvents.some((ev) => ev.partial || ev.session !== todo.session) &&
        this.interactiveEmptyTodoSig.get(todo) === headSig;
      if (!skipInteractiveEmpty && !todo.hasFullSnapshot() && !todo.hasTurnBoundary() && page?.more && page.nextBefore) {
        await this.backfillTodos(
          todo,
          pageEvents,
          page.nextBefore,
          native,
          interactive ? TODO_INTERACTIVE_BACKFILL_MAX_PAGES : TODO_HISTORY_BACKFILL_MAX_PAGES,
        );
        if (
          interactive &&
          !native &&
          !todo.list &&
          !todo.hasTurnBoundary() &&
          pageEvents.length > 0 &&
          !pageEvents.some((ev) => ev.partial || ev.session !== todo.session)
        ) {
          this.interactiveEmptyTodoSig.set(todo, headSig);
        }
      }
      const stopBackfillAtBoundary = isAgySession && todo.hasTurnBoundary();
      let hasTruncatedAgySteps = false;
      if (isAgySession && !stopBackfillAtBoundary) {
        for (let i = pageEvents.length - 1; i >= 0; i -= 1) {
          const ev = pageEvents[i]!;
          if (ev.kind === "user_message") break;
          if (ev.kind === "system") {
            const sub = (ev.subtype ?? "").toLowerCase();
            if (sub === "checkpoint" || sub === "compact" || sub === "compaction") break;
          }
          if (ev.kind === "tool_call" && /^update_steps$/i.test((ev.name ?? "").replace(/^default_api:/i, ""))) {
            if (ev.truncated) {
              hasTruncatedAgySteps = true;
              break;
            }
            const rawSteps =
              ev.input && typeof ev.input === "object" && !Array.isArray(ev.input)
                ? (ev.input as Record<string, unknown>).steps
                : ev.input;
            if (typeof rawSteps === "string") {
              if (rawSteps.includes("<truncated")) {
                hasTruncatedAgySteps = true;
                break;
              }
              try {
                JSON.parse(rawSteps);
              } catch {
                hasTruncatedAgySteps = true;
                break;
              }
            }
          }
        }
      }
      if ((!todo.list || hasTruncatedAgySteps) && !stopBackfillAtBoundary && isAgySession) {
        const sourcePath = await this.uniflo.sessionSourcePath(a.sessionKey).catch(() => undefined);
        const tailSteps = await readAntigravityLatestStepsEvent(a.sessionKey, sourcePath).catch(() => undefined);
        if (tailSteps) todo.observe(tailSteps);
      }
    });
  }
  private async refreshRuntimeBackground() {
    if (this.stopped || this.backgroundRuntimeBusy) return;
    void ensureResidentBrowserBridgeDiscovery().catch(() => {});
    void ensureResidentComputerUseBridgeDiscovery().catch(() => {});
    if (!this.agents.length) return;
    this.backgroundRuntimeBusy = true;
    try {
      const todoTargets = this.agents.filter(
        (a) =>
          Boolean(a.sessionKey) &&
          !a.dormant && !a.isShell &&
          !a.exitedToShell &&
          (this.runtimeDemand.has(binding(a)) || a.status === "working" || !this.todos.has(a.sessionKey!)),
      );
      await Promise.all([this.refreshProcessViews(), boundedMap(todoTargets, FS_READ_WIDTH, (a) => this.readTodos(a))]);
      if (!this.stopped) this.publish();
    } finally { this.backgroundRuntimeBusy = false; }
  }
  private runtimeView(a: Agent) {
    const view = this.processViews.get(a.key), todoList = a.sessionKey ? this.todos.get(a.sessionKey)?.list : undefined;
    return { processes: view?.identity === binding(a) ? view.processes : [], ...(todoList ? { todoList } : {}) };
  }
  private async readModelText(a: Agent) {
    const text = a.source === "hc" ? await this.hc.snapshotText(a.localId, 20) : a.source === "herdr" ? (await this.herdr.read(a.localId, 20)).text : "";
    return endsInPanel(text) ? "" : text.trimEnd().split("\n").slice(-MODEL_FOOTER_LINES).join("\n");
  }
  /** Bounded per-agent dedup sets of completed `terminal.input` `inputId` retries. */
  private recentTerminalInputIds = new Map<string, Set<string>>();
  /** In-flight `terminal.input` promises keyed by `${agentKey}\0${inputId}` so retries await the true outcome. */
  private inflightTerminalInputIds = new Map<string, Promise<{ ok: true }>>();
  /** Per-agent, per-caller resize watermark (`mountGen` + monotonic `seq`) so out-of-order resizes never overwrite newer sizes without stalling remounts or other clients. */
  private lastTerminalResizeSeq = new Map<string, Map<string, { mountGen: number; seq: number }>>();
  /** Per-agent serialization chain for `hc.resize` so concurrent resizes never race out of order. */
  private resizeChains = new Map<string, Promise<void>>();
  /** Number of PTY spawns currently in flight across `newTerminal()` / spatial split to prevent TOCTOU bursts past `MAX_CONCURRENT_PTYS`. */
  private creatingPtys = 0;

  private recordRecentTerminalInputId(agentKey: string, inputId: string): void {
    let seen = this.recentTerminalInputIds.get(agentKey);
    if (!seen) {
      seen = new Set();
      this.recentTerminalInputIds.set(agentKey, seen);
    }
    seen.add(inputId);
    while (seen.size > MAX_RECENT_TERMINAL_INPUT_IDS) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
  /** Single-flight coalescing for concurrent on-demand `sessionOf()` refreshes. */
  private sessionBindInflight = new SessionBindBatch();
  /** Per-agent last emission timestamp for unresolved session-binding diagnostics (throttled). */
  private sessionBindDiag = new SessionBindDiagDeduper(SESSION_BIND_DIAG_COOLDOWN_MS);
  private codexScreenHints = new Map<string, CodexScreenHint>();
  private codexScreenProbes = 0;
  /**
   * Sources that did not answer are looked for again this often. After a reboot or a login the
   * daemon can start before the herdr app or Uniflo; without this it would never read
   * conversations until it was restarted.
   */
  sourceRetryMs = 30_000;
  /** How often a conversation stream reads the page: without Uniflo's push, and as recovery beside it. */
  sessionPollMs = 250;
  sessionPollLiveMs = 20_000;
  /** Faster safety-net catch-up interval while an agent is actively working under live SSE. */
  sessionPollWorkingLiveMs = 3_000;
  private sourceTimer: NodeJS.Timeout | null = null;
  private findingSources = false;
  private sourcesLogged = false;
  /** Text typed into busy agents that their programs have not taken yet. */
  waits = new InputWaits();
  private waitTimer: NodeJS.Timeout | null = null;
  private screenQueueTimer: NodeJS.Timeout | null = null;
  screenQueueMs = 5000;
  private screenQueuesInFlight: Promise<void> | null = null;
  private screenQueuesTrailing: Promise<void> | null = null;
  private rescanScreenQueues = false;
  private interactionRescanTimer: NodeJS.Timeout | null = null;
  /** This computer's own log lines, uploaded to the relay every minute. */
  logs = new LogBuffer();
  private logTimer: NodeJS.Timeout | null = null;
  private urgentLogTimer: NodeJS.Timeout | null = null;
  private stopTelemetry: ReturnType<typeof startHostTelemetry> | null = null;
  /** How often the log ring is uploaded. */
  logEveryMs = 5_000;
  /** How long agent.create waits for a program before typing its first task (tests shorten it). */
  firstTaskOptions: TypeTaskOptions = {};
  /** Where pictures for agents of the herdr terminal app are kept (tests point it elsewhere). */
  filesDir = FILES_DIR;
  /** Folders `files.list` / `files.read` never show: this computer's own settings, with its token. */
  privateDirs = [CONFIG_DIR];
  /** config.json as last read (logging settings; changes are logged). */
  private settings: LoadedClientConfig;
  private settingsStamp = "";
  /** Versions of herdr, Uniflo (`--version`) and the Herdr app, looked up at start (again by the upstream check). */
  private toolVersions: { herdr?: string; uniflo?: string; app?: string } = {};
  /** Full paths of herdr and uniflo as findPrograms found them (a service's PATH is bare). */
  private toolBins: { herdr?: string; uniflo?: string } = {};
  /** Newer upstream releases, from `<state>/upstream.json` and the daily check (cli.ts schedules it). */
  private upstream: UpstreamLatest | undefined;
  /** Local probes and release checks form one snapshot. Only the newest request may publish it. */
  private upstreamGeneration = 0;
  private initialToolLookup?: Promise<void>;
  private connectedToolRefresh?: Promise<void>;
  /** Target release versions for which managed co-upgrade has already been triggered (deduped). */
  private coUpgradedVersions = new Set<string>();
  /** Serializes managed co-upgrade runs so strictly newer releases execute cleanly after prior ones. */
  private coUpgradeChain: Promise<void> = Promise.resolve();
  /** Single-flight hc terminal refresh used when `files.list` races a freshly split local terminal. */
  private filesListHcRefreshInFlight: Promise<void> | null = null;
  /** Single-flight coalescing map for concurrent identical `files.list` directory scans. */
  private filesListInFlight = new Map<string, Promise<RpcResult<"files.list">>>();
  private readonly assistantServices = new AssistantServiceManager();
  private directP2p: HostDirectP2pStack;
  private readonly darwinLsofCooldown = new DarwinLsofCooldownGate(); private readonly testSandbox: HostTestSandboxConfig; private readonly defaultAdapters = { hc: this.hc, herdr: this.herdr, uniflo: this.uniflo };

  constructor(opts: HostOptions) {
    this.opts = opts; this.testSandbox = createHostTestSandbox({ restoreStatePath: opts.restoreStatePath, allowRealLocalServices: opts.allowRealLocalServices });
    // H1: never block Host's 100ms publishNow() event loop with synchronous JSONL tail reads.
    this.uniflo.asyncTranscriptMeta = true; setSharedProbePressureReader(() => ({ pressure: this.loadCtrl.pressure, foregroundRpcs: this.loadCtrl.foregroundRpcs }));
    const out = opts.log ?? ((m: string) => console.log(formatHostdLogLine(m)));
    this.logOut = out;
    // Every plain line also goes to the relay's log, so trouble here can be seen from there.
    this.log = (m) => {
      out(m);
      this.keep(levelOf(m), "hostd", m);
    };
    this.settings = readClientConfig();
    this.settingsStamp = this.stampOf(this.settings);
    this.settingsFileStat = this.statSettingsFile(this.settings.path);
    this.deviceId = opts.config.deviceId;
    this.portal = new PortalManager({
      hostId: () => this.deviceId,
      getAgents: () => this.agents,
      getTerminals: () => this.hc.terminals,
      getFilesOptions: () => ({
        privateDirs: [
          ...this.privateDirs,
          join(homedir(), ".agents", "credentials"),
          join(homedir(), "Library", "Keychains"),
        ],
        extraRoots: [this.filesDir, homedir(), tmpdir(), "/tmp"],
      }),
      getDirectInfo: () => ({
        port: this.direct.port,
        addrs: directAddrs(),
        connectedCount: this.direct.connected().length + this.webrtc.connected().length,
      }),
      hasRemoteViewers: () => {
        if (this.direct.connected().length > 0) return true;
        if (this.webrtc.connected().length > 0) return true;
        if (this.streamMeta.size > 0 || this.portal.hasActiveWatchers()) return true;
        for (const d of this.devices.values()) {
          if (d.kind === "viewer" && d.online) return true;
        }
        return false;
      },
      onPortalEvent: (ev) => {
        if (ev.kind !== "portal_event") return;
        const targetAgent = ev.item.agentKey;
        for (const [id, meta] of this.streamMeta) {
          if (meta.kind === "terminal" && (!targetAgent || meta.agent === targetAgent)) {
            this.sendStream(id, ev);
          }
        }
      },
      log: (level, msg, data) => this.note(level, "portal", msg, data),
    });
    let managedRoot: string | undefined;
    try {
      managedRoot = findLayout().root;
    } catch {
      // Source checkouts and containers have no local installation ticket.
    }
    this.toolUpdater = new ToolUpdateManager({
      hostVersion: HOSTD_VERSION,
      hostdHandoff: () => managedRoot ? readHostdHandoff(managedRoot, this.deviceId, `releases/${basename(APP_ROOT)}`) : undefined,
      resumeRollback: managedRoot ? (id) => resumeRollback(managedRoot, this.deviceId, id) : undefined,
      hcBin: () => defaultHcBin(),
      hc: this.hc,
      app: this.app,
      getTools: () => this.tools(),
      automaticEnabled: (id) => this.shouldAutoUpgrade(id),
      isManagedInstall: () => this.isManagedInstall(),
      channel: () => effectiveUpdateChannel(this.settings.config.update.channel, HOSTD_VERSION),
      busy: (id) => this.busyForUpdate(id),
      busyReasons: () => this.activeWorkReasons(),
      setToolVersion: (id, ver) => {
        this.upstreamGeneration++;
        if (id === "hc") {
          this.hc.version = ver;
        } else if (ver) {
          this.toolVersions[id] = ver;
        } else {
          delete this.toolVersions[id];
        }
      },
      setLatestVersion: (id, ver) => {
        if (ver) {
          this.upstream = { ...(this.upstream ?? {}), [id]: ver };
        }
      },
      refreshUpstream: () => this.checkUpstream(),
      getToolBin: (id) => this.toolBins[id],
      setToolBin: (id, bin) => {
        this.toolBins[id] = bin;
      },
      ...(opts.updateHostd ? { updateHostd: opts.updateHostd } : {}),
      log: (m) => this.log(m),
    });
    this.chunkedPut = new ChunkedPutManager({
      filesDir: () => this.filesDir,
      putThroughHc: (localId, file) => this.hc.put(localId, file),
      onLog: (level, msg, data, kind) => this.note(level, kind ?? "files", msg, data),
    });
    this.directP2p = createHostDirectP2pStack({ getDirectTcpPort: () => this.direct.port, log: (m) => this.log(m) });
    this.direct = new DirectServer({
      port: opts.config.directPort, hostId: () => this.deviceId,
      onOpen: (peer) => { this.note("info", "direct", `direct peer open ${this.who(peer.deviceId)} (${peer.tag})`); this.stopTelemetry?.notifyActivity(); },
      onFrame: (peer, f) => this.onDirectFrame(peer, f),
      onClose: (peer) => { this.note("info", "direct", `direct peer closed ${this.who(peer.deviceId)} (${peer.tag})`); this.stopStreams((id) => id.startsWith(peer.tag)); this.stopTelemetry?.notifyActivity(); },
      onHttpRequest: async (req, res) => (await this.chunkedPut.handleHttpRequest(req, res)) || (await this.portal.tickets.handleHttpRequest(req, res)) || (await this.deliverables.handleHttpRequest(req, res)),
      log: (m) => this.log(m), localBootstrapPath: opts.directBootstrapPath ?? null,
      extraEndpoints: () => this.directP2p.getExtraEndpoints(),
      udpOffer: (d, t, k, e) => this.directP2p.issueUdpOffer(d, t, k, e),
      bridgeBufferedBytes: (port) => this.directP2p.getBridgeBufferedBytes(port),
    });
    this.webrtc = new WebRtcDirectServer({
      hostId: () => this.deviceId,
      onOpen: (peer) => this.note("info", "direct", `webrtc peer open ${this.who(peer.deviceId)} (${peer.tag})`),
      onFrame: (peer, f) => this.onDirectFrame(peer, f),
      onClose: (peer) => {
        this.note("info", "direct", `webrtc peer closed ${this.who(peer.deviceId)} (${peer.tag})`);
        this.stopStreams((id) => id.startsWith(peer.tag));
      },
      chunkedPut: this.chunkedPut,
      portalTickets: this.portal.tickets,
      log: (level, kind, msg, data) => this.note(level, kind, msg, data),
    });
    this.unifloSupervisor = new UnifloDaemonSupervisor({
      baseUrl: this.uniflo.baseUrl,
      token: this.uniflo.authToken,
      enabled: () => this.shouldAutoStartUniflo(),
      isHealthy: () => this.uniflo.available(),
      onStarted: () => {
        if (!this.stopped) void this.findSources();
      },
      log: (level, msg, data) => this.note(level, "uniflo", msg, data),
    });
    this.uniflo.onMissingBackgroundSession = key => {
      if (this.stopped) return;
      for (const agent of this.agents) if (agent.sessionKey === key) this.dropMissingSession({ agent, key, owner: sessionOwner(agent) });
    };
    this.uniflo.onSessionDiscovered = () => { if (!this.stopped) this.unboundBindEscalator.triggerNow(); };
    this.uniflo.onChildrenChanged = (parentKey) => { this.childrenReads.invalidateTag(parentKey); };
    this.uniflo.jsonWorkerOffloadBytes = () => this.loadCtrl.jsonWorkerOffloadBytes(UNIFLO_JSON_WORKER_BYTES);
    this.uniflo.onStreamDisconnected = () => {
      if (this.stopped || !this.shouldAutoStartUniflo()) return;
      void this.unifloSupervisor.ensureRunning("crash").then((ok) => {
        if (ok && !this.stopped) this.uniflo.triggerRefreshSoon(true);
      });
    };
    this.sessionRestorer = new AgentSessionRestorer({
      statePath: this.testSandbox.restoreStatePath,
      deviceId: () => this.deviceId,
      writable: () => !this.opts.readOnly,
      autoResumeEnabled: () => this.restorePolicy().autoResume,
      autoResumeAfterCrash: () => this.opts.config.autoResumeAfterCrash !== false && this.restorePolicy().autoResume,
      autoResumeMode: () => this.restorePolicy().autoResumeMode,
      autoContinueEnabled: () => this.restorePolicy().autoContinueOnRestart,
      maxResumesPerBoot: (() => {
        const raw = Number(brandEnv("MAX_RESUMES_PER_BOOT"));
        return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : HOST_DEFAULT_MAX_RESUMES_PER_BOOT;
      })(),
      onQuietSessionRestored: ({ address, harness }) => {
        this.quietRestoredByAddr.set(address, { harness });
      },
      getTerminals: () => this.hc.terminals,
      refreshLiveTerminals: () => this.hc.list(),
      listAllTerminals: () => this.hc.listAll(),
      setKeep: (addr, enabled) => this.hc.setKeep(addr, enabled),
      sendToTerminal: (addr, cmd) => {
        const term = this.hc.terminals.get(addr);
        const shell = term ? HcAdapter.harness(term).toLowerCase() : "";
        return this.hc.sendShell(addr, this.sessionBindings.resume(addr, cmd, this.hrpEnabled, shell, term));
      },
      sendContinuePrompt: (addr, text, harness, { target, ...guard }) =>
        this.hc.send(addr, text, true, { harness, ...guard }, target),
      closeTerminal: (addr) => this.hc.kill(addr),
      // A visible-only editor probe needs the rendered attributes to distinguish hints from drafts.
      snapshotTerminalTail: async (addr, lines = 6) => lines === 0
        ? (await this.hc.snapshotWithMeta(addr, lines))?.ansi ?? ""
        : this.hc.snapshotText(addr, lines),
      respawnTerminal: async (o) => {
        const receipt: { terminal?: HcTerminal } = {};
        const spawned = await this.newTerminal(
          generation => this.app.open({ space: o.space, folder: o.folder, argv: o.argv, generation }),
          o.argv,
          o.folder,
          { space: o.space, spaceName: o.spaceName, tabName: o.tabName },
          receipt,
        );
        return { ...spawned, receipt: receipt.terminal };
      },
      rootSessionKey: (key) => (this.sources.includes("uniflo") ? this.uniflo.rootSessionKey(key) : key),
      unifloReady: () => this.sources.includes("uniflo"),
      ensureUnifloReady: async () => {
        if (this.sources.includes("uniflo")) return true;
        const ok = await this.unifloSupervisor.ensureRunning("recovery");
        if (ok && !this.stopped) await this.findSources();
        return this.sources.includes("uniflo");
      },
      onRecoveryCompleted: () => {
        if (this.stopped) return;
        void Promise.all([this.hc.list().catch(() => undefined), this.refreshNames().catch(() => undefined)]).then(() => {
          if (!this.stopped) this.publishNow();
        });
      },
      listRecentUnifloSessions: (limit) =>
        this.sources.includes("uniflo") ? this.uniflo.list(undefined, limit).catch(() => []) : Promise.resolve([]),
      readSessionTailEvents: async (key, limit) =>
        this.sources.includes("uniflo") ? (await this.uniflo.events(key, limit, undefined, { bypassCache: true })).events : [],
      queryUnifloSessions: (q, limit) =>
        this.sources.includes("uniflo") ? this.uniflo.list(q, limit).catch(() => []) : Promise.resolve([]),
      unifloResume: (key) =>
        this.sources.includes("uniflo") ? this.uniflo.resume(key).catch(() => null) : Promise.resolve(null),
      installedLaunchers: () => this.installed(),
      collectAgents: () => this.collect(),
      publishedAgents: () => this.agents,
      log: (level, msg, data) => this.note(level, "restore", msg, data),
    });
  }

  /** Direct links are on unless `"direct": false` in hostd.json or ATMAMIS_DIRECT=0 / HERDR_POCKET_DIRECT=0. */
  private async startDirect(): Promise<void> {
    if (this.opts.config.direct === false || brandEnv("DIRECT") === "0") return;
    try {
      await this.direct.start();
      this.log(`direct links on port ${this.direct.port}`);
      if (this.direct.port) void this.directP2p.start(this.direct.port);
    } catch (e) {
      this.log(`direct links off: ${(e as Error).message}`);
    }
  }

  /** A frame from a phone on a direct link: the same calls and streams as through the relay. */
  private onDirectFrame(peer: DirectPeer, f: Record<string, unknown>): void {
    if (!f || typeof f !== "object" || Array.isArray(f)) return;
    const id = typeof f.id === "string" ? f.id : "";
    if (f.type === "ping") {
      const hostQueue = peer.queueStats?.();
      const ch = typeof f.ch === "string" ? f.ch : undefined;
      if (hostQueue) {
        const bulkQueueBytes = hostQueue.bulkQueueBytes ?? 0;
        // On WebRTC, interactive `queueBytes` reports only interactive channel buffering (`hp-fast`/`hp-rpc`)
        // so in-flight bulk file/media transfers (`bulkLane`, `hp-bulk`, `hp-get`, `hp-portal`) do not trip
        // Desktop's interactive congestion threshold; bulk depth is reported separately in `bulkQueueBytes`.
        const queueBytes =
          peer.transportKind === "webrtc"
            ? (hostQueue.bufferedBytes ?? 0)
            : (hostQueue.bufferedBytes ?? 0) +
              (hostQueue.sctpFlightBytes ?? 0) +
              (hostQueue.sctpOutboundChunks ?? 0) * 1200;
        peer.send({
          type: "pong",
          t: f.t,
          queueBytes,
          ...(bulkQueueBytes > 0 ? { bulkQueueBytes } : {}),
          hostQueue,
          ...(ch ? { ch } : {}),
        });
      } else {
        peer.send({ type: "pong", t: f.t, ...(ch ? { ch } : {}) });
      }
    }
    else if (f.type === "rpc" && id && typeof f.method === "string") {
      void this.handleRpc({ type: "rpc", id, from: peer.deviceId, method: f.method as RpcMethod, params: f.params }, (x) => peer.send(x));
    } else if (f.type === "stream_subscribe" && id && (f.stream === "terminal" || f.stream === "session" || f.stream === "portal")) {
      const reply = (x: ClientFrame) => peer.send("id" in x && typeof x.id === "string" ? { ...x, id: x.id.slice(peer.tag.length) } : x);
      const replyBinary = peer.sendBinary
        ? {
            send: (bytes: Uint8Array) => peer.sendBinary!(bytes),
            wireId: id,
            coalescing: peer.transportKind === "webrtc",
          }
        : undefined;
      void this.handleStreamSubscribe(
        { type: "stream_subscribe", id: peer.tag + id, from: peer.deviceId, stream: f.stream, params: f.params },
        reply,
        peer.bufferedBytes,
        replyBinary,
      );
    } else if (f.type === "stream_unsubscribe" && id) this.stopStream(peer.tag + id);
  }

  private stopStreams(which: (id: string) => boolean): void {
    for (const id of [...this.streamStops.keys(), ...this.streamMeta.keys()]) if (which(id)) this.stopStream(id);
  }

  /** A structured line for the relay's log; warnings, errors, file-put, browser diagnostics and slow RPCs (>=1s) also mirror to stdout/file log. */
  note(level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>): void {
    this.keep(level, kind, msg, data);
    const ms = typeof data?.ms === "number" ? data.ms : 0;
    const shouldMirror =
      level === "warn" ||
      level === "error" ||
      kind === "files" ||
      kind === "browser" ||
      kind === "session.bind" ||
      kind === "restore" ||
      ((kind === "rpc" || kind === "rpc.read") && ms >= 1000);
    if (shouldMirror) {
      const suffix = data && Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : "";
      this.logOut(`[${kind}.${level}] ${msg}${suffix}`);
    }
  }

  /** Into the ring, unless below `logging.level` in config.json. */
  private keep(level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>): void {
    const rank: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
    if (rank[level] < rank[this.settings.config.logging.level]) return;
    this.logs.push(level, kind, msg, data);
    if ((level === "warn" || level === "error") && this.logTimer !== null && !this.urgentLogTimer && this.connected) {
      this.urgentLogTimer = setTimeout(() => {
        this.urgentLogTimer = null;
        if (!this.stopped) this.flushLogs();
      }, 400);
      this.urgentLogTimer.unref?.();
    }
  }

  private stampOf(c: LoadedClientConfig): string {
    return JSON.stringify([c.exists, c.blank, c.config, c.problems.map((p) => p.key + p.message)]);
  }

  private statSettingsFile(filePath: string) {
    try {
      const st = statSync(filePath);
      return { exists: true, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino };
    } catch {
      return { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 };
    }
  }

  /** Reads config.json again; a change (from the CLI or the desktop app) is logged with the keys it touched. */
  checkSettings(opts?: { skipAutoTrigger?: boolean }): void {
    // H2: stat-guard config.json so 5s flushLogs() avoids sync readFileSync + JSON.parse when unchanged.
    const st = this.statSettingsFile(this.settings.path);
    const prevStat = this.settingsFileStat;
    if (
      prevStat &&
      prevStat.exists === st.exists &&
      prevStat.ctimeMs === st.ctimeMs &&
      prevStat.mtimeMs === st.mtimeMs &&
      prevStat.size === st.size &&
      prevStat.ino === st.ino
    ) {
      return;
    }
    this.settingsFileStat = st;
    const next = readClientConfig(this.settings.path);
    const stamp = this.stampOf(next);
    if (stamp === this.settingsStamp) return;
    const keys = changedKeys(this.settings.config, next.config);
    const prev = this.settings.config;
    const prevAutoInstall = Boolean(prev.update.autoCheck && prev.update.autoInstall);
    const syncKeys = skillSyncKeys(this.settings, next, keys);
    this.settings = next;
    this.settingsStamp = stamp;
    if (keys.length) {
      const show = (c: ClientConfig, k: string) => JSON.stringify(getConfigValue(c, k));
      this.note("info", "config", `config.json changed: ${keys.map((k) => `${k} ${show(prev, k)} -> ${show(next.config, k)}`).join(", ")}`, { keys: keys.join(",") });
    }
    const errors = next.problems.filter((p) => p.level === "error");
    if (errors.length) this.note("warn", "config", `config.json has problems: ${errors.map((p) => `${p.key || "file"}: ${p.message}`).join("; ")}`);
    // Desktop, viewer RPCs and external editors can all bypass the CLI config handler.
    if (!this.opts.readOnly && syncKeys.length && (!process.env.NODE_TEST_CONTEXT || process.env.HRP_SKILL_HOME)) {
      maybeSyncInstalledSkillForPluginKeys(syncKeys, next.path, (msg) => this.note("info", "hrp-skill", msg));
    }
    if (this.toolUpdater && (keys.includes("update.autoInstall") || keys.includes("update.autoCheck"))) {
      const nowAutoInstall = this.shouldAutoUpgrade("hostd");
      if (!nowAutoInstall) {
        this.toolUpdater.clearDeferredAutomatic();
      } else if (!prevAutoInstall && !opts?.skipAutoTrigger) {
        this.coUpgradedVersions.clear();
        this.triggerPendingAutoUpdates();
      }
    }
  }

  /** Sends what the ring holds, at most a few batches at a time (none with `logging.upload: false`). */
  flushLogs(): void {
    this.checkSettings();
    if (!this.stopped) {
      void this.toolUpdater.retryDeferred(this.connected).catch((e) => this.note("warn", "update", `idle retry skipped: ${e.message}`));
    }
    if (!this.settings.config.logging.upload) return;
    for (let i = 0; i < 5 && this.logs.size && this.connected; i++) {
      const entries = this.logs.take(200);
      this.send({ type: "log", entries });
    }
  }

  async start(): Promise<void> {
    await this.peerTimeline.load(join(stateDir(), "peer-timeline.json")); if (!process.env.NODE_TEST_CONTEXT) await this.deliverables.load(join(stateDir(), "deliverables-registry.json")); this.peerProjectionRev += 1;
    if (!process.env.NODE_TEST_CONTEXT) {
      const savedLaunches = loadPersistedLaunches(join(stateDir(), "hrp-launches.json"));
      if (savedLaunches.length > 0) this.sessionBindings.hydrateLaunches(savedLaunches);
      const savedAcp = loadAcpSavedSessions(this.acpSessionsFilePath());
      if (savedAcp.length > 0) {
        this.acpRunner.restoreSessions(savedAcp);
        this.note("info", "acp", `restored ${savedAcp.length} saved ACP session(s)`);
      }
    }
    const cfg = this.settings;
    const set = cfg.raw ? Object.entries(cfg.raw).filter(([k]) => k !== "version").length : 0;
    this.note("info", "config", `config.json ${cfg.exists ? `read (${set} section(s) set)` : "not created, defaults"}: ${clientConfigPath()}`, {
      level: cfg.config.logging.level,
      upload: cfg.config.logging.upload,
      region: cfg.config.update.region,
    });
    for (const p of cfg.problems.filter((x) => x.level === "error")) this.note("warn", "config", `config.json ${p.key || "file"}: ${p.message}`);
    this.upstream = readUpstreamCache()?.latest;
    this.initialToolLookup = this.lookUpTools().catch(() => this.log("tool discovery unavailable"));
    if (!process.env.NODE_TEST_CONTEXT) {
      warmOmpQuotasInBackground();
      if (!this.opts.readOnly) {
        void this.acpRunner.discoverAcpHarnesses({ cwd: this.ensureAssistantHome() }).catch(() => {});
      }
      try {
        if (!this.opts.readOnly && this.hrpEnabled) ensureExperimentalHrpCollabSkill({ configPath: this.settings.path });
      } catch (err) {
        this.note("warn", "hrp-skill", `experimental hrp auto-collab sync skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await this.findSources();
    if (!this.sources.includes("hc") && !this.sources.includes("herdr")) {
      this.log("no herdr runtime found: start the herdr app (hc) or `herdr` first. Waiting anyway.");
    }
    if (this.sources.length < 3) {
      this.sourceTimer = setInterval(() => void this.findSources(), this.sourceRetryMs);
      this.sourceTimer.unref?.();
    }
    this.logTimer = setInterval(() => this.flushLogs(), this.logEveryMs);
    this.logTimer.unref?.();
    if (!process.env.NODE_TEST_CONTEXT && this.opts.config.direct !== false && brandEnv("DIRECT") !== "0") {
      await this.webrtc.prewarm().catch(() => {});
    }
    this.stopTelemetry = startHostTelemetry(
      (level, kind, msg, data) => this.note(level, kind, msg, data),
      () => ({ agentCount: this.agents.length, activeStreams: this.streamStops.size, directPeers: this.direct.connected().length, portal: this.portal.browser.getRuntimeStats() }),
      60_000,
      { onEventLoopSample: (sample) => { this.loadCtrl.observeLag(sample.lagMs); }, drainRpcPulse: () => this.rpcPerf.drainPulseSummary() },
    );
    this.screenQueueTimer = setInterval(() => {
      if (!this.loadCtrl.shouldDeferBackground("screenQueue")) void this.refreshScreenQueues();
    }, this.screenQueueMs);
    this.screenQueueTimer.unref?.();
    this.portsTimer = setInterval(() => {
      if (this.loadCtrl.shouldDeferBackground("portsAndRuntime")) return;
      void this.refreshListeningPorts();
      void this.refreshRuntimeBackground().catch(() => { });
    }, RUNTIME_REFRESH_MS);
    this.portsTimer.unref?.();
    void this.refreshListeningPorts();
    const hook = await this.portal.startHookAndShims().catch(() => null);
    if (hook?.execWrapper) this.app.execWrapper = hook.execWrapper;
    const aiBrowserEngine = getResidentAiBrowserEngine();
    this.portal.bindAiBrowserEngine(aiBrowserEngine);
    void startResidentBrowserBridge(aiBrowserEngine).catch((err) => {
      this.note("warn", "browser", `resident browser bridge failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    const cuEngine = getResidentComputerUseEngine({
      resolveDisplayBounds: (displayId) => this.portal.capture.resolveDisplayBounds(displayId),
    });
    this.portal.bindComputerUseEngine(cuEngine);
    this.ensureResidentComputerUseBridge();
    await this.startDirect();
    this.connect();
  }

  private ensureResidentComputerUseBridge(): void {
    const cuEngine = getResidentComputerUseEngine();
    if (!this.opts.readOnly && !process.env.NODE_TEST_CONTEXT) {
      startSharedOpenCuAutoUpdater({
        isEnabled: () => isComputerUseEnabled(),
        activeSessionCount: () => cuEngine.activeSessionCount(),
        discoverRuntime: () => discoverOpenCuRuntime(undefined, "launch"),
        installRuntime: (opts) => installOpenCuRuntime(opts),
        onLog: (level, kind, msg, data) => this.note(level, kind, msg, data),
      });
    }
    if (isResidentComputerUseBridgeRunning()) return;
    void startResidentComputerUseBridge(cuEngine, {
      onLog: (level, kind, msg, data) => this.note(level, kind, msg, data),
    }).catch((err) => {
      this.note("warn", "cu", `resident computer-use bridge failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Turns on every source that answers and is not on yet. The first time it logs the whole
   * list; later, only what came up, and the relay is told (a second hello updates the device).
   */
  async findSources(): Promise<void> {
    if (this.findingSources || this.stopped) return;
    this.findingSources = true;
    try {
      await this.probeSources();
    } finally {
      this.findingSources = false;
    }
    // All three on: nothing left to look for.
    if ((["hc", "herdr", "uniflo"] as const).every((s) => this.sources.includes(s)) && this.sourceTimer) {
      clearInterval(this.sourceTimer);
      this.sourceTimer = null;
    }
  }

  private shouldAutoStartUniflo(): boolean {
    if (this.opts.readOnly) return false;
    if (this.opts.autoStartUniflo !== undefined) return this.opts.autoStartUniflo;
    if (/^(0|false|off|no)$/i.test(brandEnv("AUTO_START_UNIFLO") ?? "")) return false;
    if (process.env.NODE_TEST_CONTEXT) return false;
    return true;
  }

  private async probeSources(): Promise<void> {
    const has = (s: AgentSource) => this.sources.includes(s);
    const { skipHc, skipHerdr, skipUniflo } = resolveSandboxProbeSkips(this.testSandbox, { hc: this.hc, herdr: this.herdr, uniflo: this.uniflo }, this.defaultAdapters, { hc: HcAdapter.prototype.available, herdr: HerdrAdapter.prototype.available, uniflo: UnifloAdapter.prototype.available });
    const [hc, herdr, initialUniflo] = await Promise.all([
      has("hc") || skipHc ? false : this.hc.available(),
      has("herdr") || skipHerdr ? false : this.herdr.available(),
      has("uniflo") || skipUniflo ? false : this.uniflo.available(),
    ]);
    let uniflo = initialUniflo;
    if (!has("uniflo") && !uniflo && !this.stopped && this.shouldAutoStartUniflo()) {
      uniflo = await this.unifloSupervisor.ensureRunning(this.sourcesLogged ? "probe" : "boot").catch(() => false);
    }
    if (this.stopped) return;
    const added: string[] = [];
    if (hc) {
      this.sources.push("hc");
      this.hc.on("change", () => {
        // The activity edge cannot wait for a debounce which a rapid status stream can keep resetting.
        if (this.sessionRestorer.hasActivityEdge(this.hc.terminals)) this.publishNow();
        else this.publish();
        this.portal.observeTerminalsUpdated();
        const pidSig = this.terminalPidSig();
        if (pidSig !== this.lastTerminalPidSig) {
          this.lastTerminalPidSig = pidSig;
          this.schedulePortsRefresh();
        }
      });
      this.hc.on("doc", () => {
        this.namesScheduler.notifyEvent();
        void this.refreshNames().then(() => this.publish());
      });
      this.hc.start();
      this.sessionRestorer.scheduleRecovery();
      void this.refreshNames();
      this.namesScheduler.start();
      added.push(`herdr GUI core (hc) ${this.hc.version ?? ""}`.trim());
    }
    if (herdr) {
      this.sources.push("herdr");
      this.herdr.on("change", this.publish);
      this.herdr.start();
      added.push("herdr TUI");
    }
    if (uniflo) {
      this.unifloSupervisor.notifyHealthy();
      this.sources.push("uniflo");
      this.uniflo.start(this.publish, (sessionKey, ev) => {
        this.observeLiveSessionEvent(sessionKey, ev);
      });
      this.sessionRestorer.onUnifloReady();
      added.push("uniflo");
    }
    if (!this.sourcesLogged) {
      this.sourcesLogged = true;
      this.log(
        `sources: herdr GUI core (hc) ${has("hc") ? `✓ ${this.hc.version ?? ""}` : "✗"} · herdr TUI ${has("herdr") ? "✓" : "✗"} · uniflo ${has("uniflo") ? "✓" : "✗"}`,
      );
      return;
    }
    if (!added.length) return;
    this.log(`source came up: ${added.join(", ")}`);
    this.note("info", "sources", `came up after start: ${added.join(", ")}`);
    if (this.connected) this.hello();
    this.publish();
  }

  private hello(): void {
    this.send({
      type: "hello",
      version: PROTOCOL_VERSION,
      platform: platform(),
      sources: this.sources,
      capabilities: { guardedIdleClose: this.idleClose.supported(), workspaceImport: !this.opts.readOnly && this.sources.includes("hc"), transientAutoResume: !this.opts.readOnly, serverMigration: true },
      appVersion: HOSTD_VERSION,
      tools: this.tools(),
    });
  }

  private failAllCalls(reason: string): void {
    for (const [id, c] of [...this.calls.entries()]) {
      clearTimeout(c.timer);
      this.calls.delete(id);
      c.reject(new Error(reason));
    }
  }

  stop(): void {
    this.stopped = true; this.testSandbox.cleanup(); this.publishDebouncer.cancel();
    this.unboundBindEscalator.dispose();
    this.replacedRecovery.clearStableTimer();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    for (const t of this.resetRefreshTimers) clearTimeout(t);
    this.resetRefreshTimers.clear();
    this.postSwitchModelRechecks.clearAll();
    this.namesScheduler.stop(); setSharedProbePressureReader(null);
    if (this.sourceTimer) clearInterval(this.sourceTimer);
    if (this.logTimer) clearInterval(this.logTimer);
    if (this.urgentLogTimer) { clearTimeout(this.urgentLogTimer); this.urgentLogTimer = null; }
    this.stopTelemetry?.();
    this.stopTelemetry = null;
    if (this.waitTimer) clearInterval(this.waitTimer);
    if (this.screenQueueTimer) clearInterval(this.screenQueueTimer);
    this.rescanScreenQueues = false;
    this.screenQueuesInFlight = null;
    this.screenQueuesTrailing = null;
    this.codexScreenHints.clear();
    if (this.interactionRescanTimer) {
      clearTimeout(this.interactionRescanTimer);
      this.interactionRescanTimer = null;
    }
    if (this.portsTimer) clearInterval(this.portsTimer);
    if (this.portsDebounceTimer) {
      clearTimeout(this.portsDebounceTimer);
      this.portsDebounceTimer = null;
    }
    this.failAllCalls("offline: host stopped");
    this.flushLogs();
    this.sessionRestorer.stop();
    this.persistAcpSessions();
    void this.acpRunner.close().catch(() => undefined);
    this.unifloSupervisor.stop();
    this.hc.stop();
    this.herdr.stop();
    this.uniflo.stop();
    this.portal.stop();
    void shutdownBrowserPluginCdp();
    stopSharedOpenCuAutoUpdater();
    void shutdownComputerUsePlugin();
    this.chunkedPut.dispose();
    this.accountRegistryInstance?.stop(); this.quotaRecoveryInstance?.stop(); this.accountPoolSyncInstance?.stop(); this.transientAutoResume.stop();
    this.assistantServices.close();
    void this.directP2p.stop(); this.direct.stop(); this.webrtc.stop();
    for (const stop of this.streamStops.values()) stop();
    this.streamStops.clear();
    this.streamMeta.clear();
    this.streamReply.clear();
    this.streamReplyBinary.clear();
    this.streamPeerBufferedBytes.clear();
    this.streamSentPortalFrame.clear();
    this.lastTerminalResizeSeq.clear();
    this.ws?.close();
  }

  // -------------------------------------------------------------------------

  /** Re-reads the desktop app's space and tab names (single-flight + probe-gated). */
  private async refreshNames(): Promise<void> {
    if (this.namesInFlight) return this.namesInFlight;
    const run = (async () => {
      let names: AppNames;
      try { names = await sharedHeavyProbeGate.run(() => this.app.names(this.hc.terminals), "background"); } catch (e) {
        if (e instanceof NoDesktopApp) return;
        const fallback = this.app.namesFromDocs(this.hc.terminals);
        if (!fallback || (this.names && fallback.spaces.size === 0)) return;
        names = fallback;
      }
      const sig = JSON.stringify([[...names.spaces], [...names.tabs], [...(names.terminals?.entries() ?? [])]]);
      if (sig === this.namesSig) return;
      this.namesSig = sig; this.names = names; this.publish();
    })().finally(() => { if (this.namesInFlight === run) this.namesInFlight = null; });
    this.namesInFlight = run;
    return run;
  }

  collect(): Agent[] {
    return measureHostStage("collect", () => this.collectSnapshot());
  }

  private collectSnapshot(): Agent[] {
    const id = this.deviceId;
    const pids = new Map<string, number | undefined>();
    const hints = new Map<string, string>();
    const created = new Map<string, number>();
    const statusMsgs = new Map<string, string>();
    const hcPreviewByKey = new Map<string, string>();
    const argvByAgent = new Map<string, string[]>();
    const noNativeStatus = new Set<string>();
    const live = new Set<number>();
    const agents: Agent[] = [];
    const appTerms = this.names?.terminals;
    const hasAppInventory = Boolean(appTerms && ((this.names?.spaces.size ?? 0) > 0 || appTerms.size > 0));
    const appSpaceNames = hasAppInventory ? new Set(this.names!.spaces.values()) : null;
    const now = Date.now();
    for (const t of this.hc.terminals.values()) {
      if (hasAppInventory && appTerms && isDetachedGhostHcTerminal(t, {
        inApp: appTerms.has(t.address), isChildOfOpen: Boolean(t.parent && appTerms.has(t.parent)),
        appSpaceNames, observedLiveAt: this.hc.observedLiveAt?.get(t.address), now,
      })) continue;
      const a = HcAdapter.toAgent(t, id, this.names);
      if (a.preview) hcPreviewByKey.set(a.key, a.preview);
      // A retained shell owner is not the program that wrote the conversation.
      const pid = a.isShell || a.exitedToShell ? undefined : t.foreground?.pid;
      const resetPid = this.sessionClearedByAgent.get(a.key)?.pid;
      const continuation = pid ? this.modelHandoffs.continuation(a.key, t) : undefined;
      if (resetPid && pid && resetPid !== pid && continuation) {
        this.sessionClearedByAgent.get(a.key)!.pid = pid;
      } else if (resetPid && pid && resetPid !== pid) {
        this.sessionClearedByAgent.delete(a.key);
        this.sessionHints.clearSessionReset(a.key);
      }
      pids.set(a.key, pid);
      // The agent's lifetime for session guesses: since its program started, not since the terminal opened.
      const born = Math.max(t.created_ms ?? 0, this.procStarts.get(pid) ?? 0);
      if (born) created.set(a.key, born);
      if (t.status?.msg?.trim()) statusMsgs.set(a.key, t.status.msg.trim());
      if (pid) live.add(pid);
      const argv = t.foreground?.argv;
      const isBareShell = a.isShell || isExitedToShell(a);
      if (!t.status && !isBareShell) noNativeStatus.add(a.key);
      const screenHint = this.codexScreenHints.get(a.key);
      const hint = isBareShell
        ? undefined
        : this.sessionHints.key(harnessId(a.harness), argv, pid, {
            agentKey: a.key, processStartedAt: born,
            screenSessionKey: screenHint && screenHint.signature === this.codexScreenSignature(a) ? screenHint.sessionKey : undefined,
          });
      if (hint || continuation) hints.set(a.key, hint ?? continuation!);
      if (!isBareShell && Array.isArray(argv) && argv.length > 1) {
        argvByAgent.set(a.key, argv);
      }
      agents.push(a);
    }
    const hcAgentKeys = new Set(agents.map((a) => a.key));
    for (const key of this.codexScreenHints.keys()) if (!hcAgentKeys.has(key)) this.codexScreenHints.delete(key);
    this.sessionBindDiag.prune(hcAgentKeys);
    this.procStarts.observe(live);
    const herdrLabels = {
      workspace: (wsId?: string) => this.herdr.resolveWorkspaceName(wsId),
      tab: (tabId?: string) => this.herdr.resolveTabName(tabId),
    };
    for (const info of this.herdr.agents) {
      if (this.herdr.isMirroredCoreAgent(info)) {
        const coreAddr = this.herdr.mirroredCoreAddrOf(info);
        if (!coreAddr || this.hc.terminals.has(coreAddr)) continue;
      }
      const native = HerdrAdapter.toAgent(info, id, herdrLabels);
      agents.push(native);
      if (native.programPid && !native.isShell && !isExitedToShell(native)) {
        pids.set(native.key, native.programPid);
        const hint = this.sessionHints.key(harnessId(native.harness), undefined, native.programPid, { agentKey: native.key });
        if (hint) hints.set(native.key, hint);
      }
    }
    this.sessionHints.prune(new Set([...pids.values()].filter((pid): pid is number => !!pid)), new Set(pids.keys()));
    const unifloEnriched = this.uniflo
      .enrich(agents, pids, hints, created, statusMsgs, noNativeStatus, this.sessionClearedByAgent, this.selfByKey)
      .map((a) => {
        const cleared = this.sessionClearedByAgent.get(a.key);
        const withClear = cleared ? { ...a, sessionClearedAt: cleared.at } : a;
        const hcPreview = !withClear.preview && !withClear.isShell && !isExitedToShell(withClear) ? hcPreviewByKey.get(withClear.key) : undefined;
        const withFallbackPreview = hcPreview ? { ...withClear, preview: hcPreview } : withClear;
        // Startup argv `--model` is lowest-precedence fallback: only fill when Uniflo did not report a model.
        if (withFallbackPreview.model || withFallbackPreview.isShell || isExitedToShell(withFallbackPreview)) return withFallbackPreview;
        const argv = argvByAgent.get(withFallbackPreview.key);
        if (!argv) return withFallbackPreview;
        const allowShortM = /^(?:codex|gemini|claude|claude-code|minimax|mcode|mimocode|mimo)$/i.test(withFallbackPreview.harness ?? "");
        for (let i = 1; i < argv.length; i += 1) {
          const arg = argv[i]!;
          if (arg === "--model" || (allowShortM && arg === "-m")) {
            const next = argv[i + 1]?.trim();
            if (next && !next.startsWith("-")) {
              return { ...withFallbackPreview, model: next };
            }
          } else if (arg.startsWith("--model=")) {
            const val = arg.slice("--model=".length).trim();
            if (val) {
              return { ...withFallbackPreview, model: val };
            }
          }
        }
        return withFallbackPreview;
      });
    if (
      this.subscreenByAgent.size || this.falseReviewBlockedByAgent.size || this.staleBlockedResumedByAgent.size || this.agyReviewBlockGate.size ||
      this.falseWorkingByAgent.size ||
      this.liveForegroundGenByAgent.size ||
      this.foregroundTurnActiveByAgent.size ||
      this.activeInteractionByAgent.size ||
      this.inlineQuotaErrorByAgent.size || this.screenSwarmWarningByAgent.size || this.unifloTailErrorByAgent.size ||
      this.liveQuestionToolByAgent.size ||
      this.lastRawStatusByAgent.size ||
      this.scannedIdleSigByAgent.size ||
      this.herdrSeenDoneKeys.size ||
      this.sessionClearedByAgent.size ||
      this.lastSendAtByAgent.size ||
      this.postSwitchModelRechecks.size ||
      this.agentPortsByKey.size
    ) {
      const liveKeys = new Set(unifloEnriched.map((a) => a.key));
      pruneAgentKeyStores(liveKeys, [
        this.subscreenByAgent, this.falseReviewBlockedByAgent, this.falseWorkingByAgent,
        this.liveForegroundGenByAgent, this.foregroundTurnActiveByAgent, this.activeInteractionByAgent,
        this.inlineQuotaErrorByAgent, this.screenSwarmWarningByAgent, this.unifloTailErrorByAgent,
        this.lastRawStatusByAgent, this.scannedIdleSigByAgent, this.herdrSeenDoneKeys,
        this.sessionClearedByAgent, this.lastSendAtByAgent, this.agentPortsByKey,
      ]);
      this.agyReviewBlockGate.prune(liveKeys);
      this.staleBlockedResumedByAgent.prune(liveKeys);
      this.falseWorkingNotedByAgent.prune(liveKeys);
      this.postSwitchModelRechecks.prune(liveKeys);
    }
    const normalized = unifloEnriched.map((a) => {
      let next = a;
      if (next.source === "herdr") {
        if (next.status === "done") {
          if (this.herdrSeenDoneKeys.has(next.key)) {
            next = { ...next, status: "idle", lastTurnDone: true };
          } else {
            next = { ...next, lastTurnDone: true };
          }
        } else {
          this.herdrSeenDoneKeys.delete(next.key);
        }
        return this.liveQuestionToolByAgent.project(next, now) ?? next;
      }
      if (next.source !== "hc") {
        this.liveQuestionToolByAgent.delete(next.key);
        return next;
      }
      const rawTerm = this.hc.terminals.get(next.localId);
      const quietRestore = this.quietRestoredByAddr.get(next.localId);
      if (quietRestore && !next.isShell && !isExitedToShell(next) && harnessId(quietRestore.harness) !== harnessId(next.harness)) {
        this.quietRestoredByAddr.delete(next.localId);
      } else if (quietRestore && !next.isShell && !isExitedToShell(next)) {
        // Silently advance `herdr.seen` if CLI startup bumped `turn` so background-restored idle sessions never flash `"done"`.
        if (rawTerm && HcAdapter.status(rawTerm) === "done") {
          const effectiveTurn = typeof rawTerm.turn === "number" && Number.isFinite(rawTerm.turn) && rawTerm.turn > 0 ? rawTerm.turn : 0;
          if (quietRestore.syncedSeenTurn !== effectiveTurn) {
            quietRestore.syncedSeenTurn = effectiveTurn;
            this.hc.recordSeenWatermark(next.localId, effectiveTurn);
            if (!this.opts.readOnly) {
              void this.hc.label(next.localId, { "herdr.seen": String(effectiveTurn) }).catch(() => {});
            }
          }
        }
        this.activeInteractionByAgent.delete(next.key);
        this.inlineQuotaErrorByAgent.delete(next.key); this.inlineErrorNotedByAgent.clear(next.key);
        this.unifloTailErrorByAgent.delete(next.key);
        this.liveQuestionToolByAgent.delete(next.key);
        if (next.status !== "working") {
          return {
            ...next,
            status: "idle" as const,
            lastTurnDone: undefined,
            statusKind: undefined,
            statusNote: undefined,
            errored: undefined,
            interaction: undefined,
            restoredQuiet: true,
          };
        }
        return { ...next, lastTurnDone: undefined, restoredQuiet: true };
      }
      const rawStatus = rawTerm ? HcAdapter.status(rawTerm) : next.status;
      const prevRaw = this.lastRawStatusByAgent.get(next.key);
      if (!prevRaw || prevRaw.status !== rawStatus) {
        this.lastRawStatusByAgent.set(next.key, {
          status: rawStatus,
          changedAt: prevRaw ? now : (rawTerm?.status_ms ?? now),
          transitioned: Boolean(prevRaw),
        });
      }
      const rawSig = this.rawHcSig(next.localId, next);

      // Priority 0: Screen-verified inline error (or Uniflo live tail error fallback) breaks working deadlocks immediately.
      const swarmWarn = this.screenSwarmWarningByAgent.get(next.key);
      const inlineErr = this.inlineQuotaErrorByAgent.get(next.key);
      const tailErr = this.unifloTailErrorByAgent.get(next.key);
      const inlineSticky = Boolean(inlineErr && shouldPreserveInlineErrorOnRawSigDrift(inlineErr.rawSig, rawSig, { rawStatus, rawErrored: Boolean(next.errored) }));
      const p0Err =
        inlineErr && inlineSticky
          ? { kind: inlineErr.error.kind, statusNote: inlineErr.error.statusNote }
          : tailErr && tailErr.rawSig === rawSig && tailErr.sessionKey === next.sessionKey
            ? { kind: tailErr.errorKind, statusNote: tailErr.statusNote }
            : null;
      if (inlineErr && !inlineSticky) { this.inlineQuotaErrorByAgent.delete(next.key); this.inlineErrorNotedByAgent.clear(next.key); }
      else if (inlineErr && inlineErr.rawSig !== rawSig) { this.scheduleInteractionRescan(300); }
      if (tailErr && (tailErr.rawSig !== rawSig || tailErr.sessionKey !== next.sessionKey)) this.unifloTailErrorByAgent.delete(next.key);
      if (p0Err) {
        this.falseReviewBlockedByAgent.delete(next.key); this.staleBlockedResumedByAgent.delete(next.key);
        this.agyReviewBlockGate.clear(next.key); this.falseWorkingByAgent.delete(next.key);
        this.activeInteractionByAgent.delete(next.key); this.liveQuestionToolByAgent.delete(next.key);
        this.foregroundTurnActiveByAgent.delete(next.key);
        return applySwarmWarningOverlay({
          ...next, status: "blocked" as const, lastTurnDone: undefined, errored: true,
          errorKind: p0Err.kind, statusKind: undefined, statusNote: p0Err.statusNote, interaction: undefined,
        }, swarmWarn);
      }
      if (next.errored) {
        this.foregroundTurnActiveByAgent.delete(next.key);
        this.falseWorkingByAgent.delete(next.key);
        if (!next.errorKind) next = { ...next, errorKind: classifyAgentErrorKind(next.statusNote) };
      }

      // Screen menus outrank structured fallbacks, but a folded count is not an actionable menu.
      const active = this.activeInteractionByAgent.get(next.key);
      if (active && active.rawSig !== rawSig) this.activeInteractionByAgent.delete(next.key);
      const projected = this.liveQuestionToolByAgent.project(next, now, active?.rawSig === rawSig ? active.interaction : undefined);
      if (projected) {
        this.falseReviewBlockedByAgent.delete(next.key); this.staleBlockedResumedByAgent.delete(next.key); this.agyReviewBlockGate.clear(next.key); this.falseWorkingByAgent.delete(next.key);
        return applySwarmWarningOverlay(projected, swarmWarn);
      }

      // Priority 3: Screen-verified false-block / post-reply resumed-block / false-working demotion bound to CAS raw signature.
      if (isFalseBlockedCandidate(next)) {
        const demotedSig = this.falseReviewBlockedByAgent.get(next.key);
        const holdUnverifiedReviewBlock =
          isAntigravityReviewBlockCandidate(next) && this.agyReviewBlockGate.shouldHoldUnverified(next.key, rawSig);
        if (!isAntigravityReviewBlockCandidate(next)) this.agyReviewBlockGate.clear(next.key);
        const resumedPhase = canResumeStaleBlocked({ status: next.status, statusKind: next.statusKind, errored: next.errored, isShell: next.isShell, isFalseBlockedCand: true })
          ? this.staleBlockedResumedByAgent.resolve(next.key, rawSig, next.sessionKey)
          : (this.staleBlockedResumedByAgent.delete(next.key), null);
        if (demotedSig === rawSig || holdUnverifiedReviewBlock) {
          this.staleBlockedResumedByAgent.delete(next.key);
          next = { ...next, status: demotedFinishedStatus(rawTerm), statusKind: undefined, statusNote: undefined };
        } else if (resumedPhase) {
          next = { ...next, status: resumedPhase === "working" ? "working" : demotedFinishedStatus(rawTerm), statusKind: undefined, statusNote: undefined };
        } else if (demotedSig !== undefined) {
          this.falseReviewBlockedByAgent.delete(next.key);
        }
      } else {
        this.falseReviewBlockedByAgent.delete(next.key); this.staleBlockedResumedByAgent.delete(next.key); this.agyReviewBlockGate.clear(next.key);
      }
      if (next.status === "working" && isFalseWorkingCandidateHarness(next.harness)) {
        if (this.hasActiveForegroundTurn(next.key, next.sessionKey)) {
          this.falseWorkingByAgent.delete(next.key);
        } else {
          const demotedSig = this.falseWorkingByAgent.get(next.key);
          if (demotedSig === rawSig) {
            next = { ...next, status: demotedFinishedStatus(rawTerm) };
          } else if (demotedSig !== undefined) {
            this.falseWorkingByAgent.delete(next.key);
          }
        }
      } else {
        this.falseWorkingByAgent.delete(next.key);
        if (next.status !== "blocked") {
          this.foregroundTurnActiveByAgent.delete(next.key);
        }
      }
      return applySwarmWarningOverlay(next, swarmWarn);
    });
    const enriched = this.waits.decorate(normalized);
    const liveKeys = new Set(enriched.map(a => a.key));
    this.inlineQuotaRecovery.prune(liveKeys); this.inlineErrorNotedByAgent.prune(liveKeys);
    this.liveQuestionToolByAgent.prune(liveKeys);
    if (this.quietRestoredByAddr.size > 0) {
      const liveHcAddrs = new Set(enriched.filter((a) => a.source === "hc").map((a) => a.localId));
      for (const addr of [...this.quietRestoredByAddr.keys()]) {
        if (!liveHcAddrs.has(addr)) this.quietRestoredByAddr.delete(addr);
      }
    }
    if (this.runtimeDemand.size) {
      const bindings = new Set(enriched.map(binding));
      for (const key of this.runtimeDemand) if (!bindings.has(key)) this.runtimeDemand.delete(key);
    }
    this.observedModels.prune(liveKeys);
    const sessions = new Set(enriched.map(a => a.sessionKey));
    for (const k of this.modelEventPos.keys()) if (!sessions.has(k)) this.modelEventPos.delete(k);
    for (const k of this.turnModelEventPos.keys()) if (!sessions.has(k)) this.turnModelEventPos.delete(k);
    for (const k of this.todos.keys()) if (!sessions.has(k)) this.todos.delete(k);
    for (const k of this.processViews.keys()) if (!liveKeys.has(k)) this.processViews.delete(k);
    for (const k of this.recentTerminalInputIds.keys()) if (!liveKeys.has(k)) this.recentTerminalInputIds.delete(k);
    for (const k of this.lastTerminalResizeSeq.keys()) if (!liveKeys.has(k)) this.lastTerminalResizeSeq.delete(k);
    for (const k of this.resizeChains.keys()) if (!liveKeys.has(k)) this.resizeChains.delete(k);
    const projected = this.sessionRestorer.projectInventory(enriched, this.hc.terminals).map((visible) => {
      if (visible.dormant) return visible;
      const a = this.observedModels.project(visible);

      const ports = this.agentPortsByKey.get(a.key);
      const next = ports && ports.length > 0 ? { ...a, listeningPorts: ports } : a;
      if (next.status === "blocked" || next.statusKind) {
        this.subscreenByAgent.delete(next.key);
        return next;
      }
      const sub = this.subscreenByAgent.get(next.key);
      return sub ? { ...next, subscreen: sub } : next;
    });
    this.snapshotBudget.apply(projected, a => this.runtimeView(a));
    if (this.hrpEnabled) this.sessionBindings.observe(projected, this.hc.terminals);
    this.selfByKey = new Map(projected.map(a => [a.key, a]));
    this.selfByLocal.clear();
    for (const a of projected) this.selfByLocal.set(a.localId, this.selfByLocal.has(a.localId) ? null : a);
    return projected;
  }

  private codexScreenSignature(a: Agent): string | undefined {
    if (a.source !== "hc" || a.dormant || a.isShell || isExitedToShell(a) || harnessId(a.harness) !== "codex") return undefined;
    const term = this.hc.terminals.get(a.localId);
    const fg = term?.foreground;
    const title = cleanTitle(term?.title);
    if (!term || !fg?.pid || !fg.cwd || !title || term.state === "finished") return undefined;
    return JSON.stringify([term.created_ms, fg.pid, fg.cwd, title, this.sessionClearedByAgent.get(a.key)?.at]);
  }

  /** Read the active Codex conversation footer off the publish loop. No keystrokes are sent. */
  private refreshCodexScreenHint(a: Agent, requested = false): Promise<void> | undefined {
    const signature = this.codexScreenSignature(a);
    if (!signature || this.stopped) return undefined;
    const previous = this.codexScreenHints.get(a.key);
    if (previous?.pending) return previous.pending;
    if (previous?.signature === signature && (a.sessionKey || (!requested && Date.now() < previous.retryAt))) return undefined;
    if (!requested && this.codexScreenProbes >= MAX_CODEX_SCREEN_PROBES) return undefined;
    const term = this.hc.terminals.get(a.localId)!;
    const cwd = term.foreground!.cwd!;
    const title = term.title!;
    const entry: CodexScreenHint = { signature, retryAt: Date.now() + CODEX_SCREEN_RETRY_COOLDOWN_MS };
    this.codexScreenHints.set(a.key, entry);
    this.codexScreenProbes += 1;
    entry.pending = (async () => {
      const screen = await this.hc.snapshotText(a.localId, CODEX_SCREEN_HISTORY_LINES);
      const clearedPrevKey = this.sessionClearedByAgent.get(a.key)?.prevSessionKey;
      const blockedSessionKeys = clearedPrevKey ? new Set([clearedPrevKey]) : undefined;
      const key = await this.sessionHints.codexScreenSession(cwd, title, screen, {
        blockedSessionKeys,
        resolveCandidate: async (candidateKey) => {
          const meta = await this.uniflo.getSessionMeta(candidateKey);
          if (!meta || meta.key !== candidateKey) return null;
          return { cwd: meta.cwd, parent: meta.parent, source: meta.source };
        },
        resolveCandidateTailTexts: async (candidateKey) => {
          const page = await this.uniflo.events(candidateKey, CODEX_DISAMBIG_UNIFLO_TAIL_LIMIT, undefined, { priority: "background" });
          const texts: string[] = [];
          for (const ev of page.events) {
            if (
              (ev.kind === "user_message" || ev.kind === "assistant_message") &&
              typeof ev.text === "string" &&
              ev.text.trim()
            ) {
              texts.push(ev.text);
            }
          }
          return texts;
        },
      });
      if (!key || this.codexScreenHints.get(a.key) !== entry || this.codexScreenSignature(a) !== signature) return;
      if (this.sessionClearedByAgent.get(a.key)?.prevSessionKey === key) return;
      const session = await this.uniflo.getSessionMeta(key);
      if (this.codexScreenHints.get(a.key) !== entry || this.codexScreenSignature(a) !== signature) return;
      const normPath = (p: string | undefined) => {
        if (!p) return "";
        const slashed = p.trim().replace(/\\/g, "/");
        if (slashed === "/" || /^[A-Za-z]:\/$/.test(slashed)) return slashed;
        return slashed.replace(/\/+$/, "");
      };
      if (session?.key !== key || session.parent || normPath(session.cwd) !== normPath(cwd)) return;
      entry.sessionKey = key;
      entry.retryAt = Infinity;
    })().catch(() => {
      // The terminal may exit or Uniflo may be reindexing. The next refresh can retry.
    }).finally(() => {
      entry.pending = undefined;
      this.codexScreenProbes -= 1;
      if (!this.stopped) this.publish();
    });
    return entry.pending;
  }

  /** CAS signature capturing raw `hc` terminal state so async screen scans never apply across state transitions. */
  private rawHcSig(
    localId: string,
    fallback?: Pick<Agent, "status" | "statusSince" | "turn" | "statusKind" | "statusNote" | "errored">,
  ): string {
    const rawTerm = this.hc.terminals.get(localId);
    if (!rawTerm) {
      if (!fallback) return "missing";
      return `fallback:${fallback.status}:${fallback.statusSince ?? 0}:${fallback.turn ?? 0}:${fallback.statusKind ?? ""}:${fallback.statusNote ?? ""}:${fallback.errored ? 1 : 0}`;
    }
    const status = HcAdapter.status(rawTerm);
    const statusKind = HcAdapter.statusKind(rawTerm) ?? "";
    const statusNote = HcAdapter.note(rawTerm) ?? "";
    const errored = HcAdapter.errored(rawTerm) ? 1 : 0;
    return `hc:${status}:${rawTerm.status_ms ?? 0}:${rawTerm.turn ?? 0}:${statusKind}:${statusNote}:${errored}`;
  }

  private bumpForegroundGen(agentKey: string): number {
    const next = (this.liveForegroundGenByAgent.get(agentKey) ?? 0) + 1;
    this.liveForegroundGenByAgent.set(agentKey, next);
    return next;
  }

  private hasActiveForegroundTurn(agentKey: string, sessionKey: string | undefined): boolean {
    if (!sessionKey) return false;
    return this.foregroundTurnActiveByAgent.get(agentKey)?.sessionKey === sessionKey;
  }

  /** Processes live Uniflo session events for Portal detection, foreground turn arbitration, and cross-harness Ask tool promotion. */
  private observeLiveSessionEvent(sessionKey: string, ev: ConvEvent): void {
    const rootKey = this.uniflo.rootSessionKey(sessionKey);
    if (ev.session && !this.uniflo.belongsToSession(sessionKey, ev.session)) return;
    const agent = this.agents.find(x => x.sessionKey === sessionKey) ??
      this.agents.find(x => x.sessionKey === rootKey);
    if (!agent) return;
    if (agent.sessionKey === sessionKey) {
      if (ev.kind === "user_message") {
        if (agent.source === "hc") this.quietRestoredByAddr.delete(agent.localId);
        this.peerTimeline.projectMany(ev, peerRef(agent), (k, id) => this.resolvePeerSender(k, id));
      }
      if (this.todoFor(agent)?.observe(ev)) { this.runtimeViewReads.drop(binding(agent)); this.publish(); }
      const role = foregroundEventRole(ev);
      const rawTermForBlock = agent.source === "hc" ? this.hc.terminals.get(agent.localId) : undefined;
      this.ongoingGoals.observeSessionEvent(ongoingGoalIdentity(agent, rawTermForBlock?.created_ms), ev); this.transientAutoResume.observeLiveEvent(agent, sessionKey, ev);
      const quotaRecovered = this.inlineQuotaRecovery.observe(agent, rawTermForBlock, ev, role);
      const rawBlockedCand = Boolean(rawTermForBlock && canResumeStaleBlocked({
        status: HcAdapter.status(rawTermForBlock), statusKind: HcAdapter.statusKind(rawTermForBlock),
        errored: HcAdapter.errored(rawTermForBlock), isShell: agent.isShell,
        isFalseBlockedCand: isFalseBlockedCandidate({ harness: HcAdapter.harness(rawTermForBlock), status: HcAdapter.status(rawTermForBlock), statusKind: HcAdapter.statusKind(rawTermForBlock), errored: HcAdapter.errored(rawTermForBlock), isShell: agent.isShell }),
      }));
      const hadLiveQ = this.liveQuestionToolByAgent.has(agent.key);
      const liveQRawSig = this.liveQuestionToolByAgent.get(agent.key)?.async && (ev.kind === "user_message" || ev.kind === "tool_result") ? this.rawHcSig(agent.localId, agent) : undefined;
      const liveQChanged = this.liveQuestionToolByAgent.observe(agent, sessionKey, ev, liveQRawSig);
      if (liveQChanged) {
        if (ev.kind === "tool_call") this.staleBlockedResumedByAgent.delete(agent.key);
        else if (hadLiveQ && !this.liveQuestionToolByAgent.has(agent.key) && rawBlockedCand) this.staleBlockedResumedByAgent.markResumed(agent.key, this.rawHcSig(agent.localId, agent), sessionKey);
        if (ev.kind !== "tool_call" && isFoldedQuestion(this.activeInteractionByAgent.get(agent.key)?.interaction)) this.activeInteractionByAgent.delete(agent.key);
      }
      if (role === "error") {
        this.foregroundTurnActiveByAgent.delete(agent.key);
        this.staleBlockedResumedByAgent.delete(agent.key);
        this.bumpForegroundGen(agent.key);
        const tailErr = agent.source === "hc" ? buildUnifloSystemErrorFallback(ev) : null;
        if (tailErr) this.unifloTailErrorByAgent.set(agent.key, { sessionKey, rawSig: this.rawHcSig(agent.localId, agent), ...tailErr });
        this.publish();
        this.scheduleInteractionRescan(150);
      } else if (role === "work") {
        this.bumpForegroundGen(agent.key);
        let entry = this.foregroundTurnActiveByAgent.get(agent.key);
        if (!entry || entry.sessionKey !== sessionKey) { entry = { sessionKey, openToolCallIds: new Set() }; this.foregroundTurnActiveByAgent.set(agent.key, entry); }
        if (ev.kind === "tool_call" && ev.call_id) entry.openToolCallIds.add(ev.call_id);
        else if (ev.kind === "tool_result" && ev.call_id) entry.openToolCallIds.delete(ev.call_id);
        const clearedFalseWorking = this.falseWorkingByAgent.delete(agent.key);
        const clearedFalseBlock = this.falseReviewBlockedByAgent.delete(agent.key) || this.agyReviewBlockGate.clear(agent.key);
        const clearedInlineQuota = (!this.inlineQuotaRecovery.pending(agent.key) && this.inlineQuotaErrorByAgent.delete(agent.key)) || this.unifloTailErrorByAgent.delete(agent.key);
        let resumedStaleBlock = false;
        if (rawBlockedCand && rawTermForBlock && !this.liveQuestionToolByAgent.has(agent.key)) {
          const curRawSig = this.rawHcSig(agent.localId, agent);
          const isRealUserReply = ev.kind === "user_message" && !ev.synthetic && (typeof rawTermForBlock.status_ms !== "number" || ev.ts >= rawTermForBlock.status_ms);
          if (isRealUserReply || this.staleBlockedResumedByAgent.resolve(agent.key, curRawSig, sessionKey) === "finished") resumedStaleBlock = this.staleBlockedResumedByAgent.markResumed(agent.key, curRawSig, sessionKey);
          if (isRealUserReply && isFoldedQuestion(this.activeInteractionByAgent.get(agent.key)?.interaction)) { this.activeInteractionByAgent.delete(agent.key); resumedStaleBlock = true; }
        }
        if (clearedFalseWorking || clearedFalseBlock || clearedInlineQuota || resumedStaleBlock) { this.publish(); this.scheduleInteractionRescan(300); }
      } else if (ev.kind === "turn_end" || (ev.kind === "assistant_message" && !ev.partial && ev.text?.trim())) {
        if (this.unifloTailErrorByAgent.delete(agent.key)) this.publish();
        if (ev.kind === "turn_end") {
          this.foregroundTurnActiveByAgent.delete(agent.key);
          this.bumpForegroundGen(agent.key);
          if (rawBlockedCand && !this.liveQuestionToolByAgent.has(agent.key) && this.staleBlockedResumedByAgent.markFinished(agent.key, this.rawHcSig(agent.localId, agent), sessionKey)) { this.publish(); this.scheduleInteractionRescan(150); }
          if (quotaRecovered && this.inlineQuotaErrorByAgent.has(agent.key)) this.scheduleInteractionRescan();
        }
      }
      if (liveQChanged) { this.publish(); void this.refreshScreenQueues(); }
      if (ev.kind === "system" && ev.subtype === "model_switch" && !ev.partial && !ev.truncated) {
        this.modelReads.drop(this.modelReadKey(agent));
        // A slash command echoed as a system event is intent, not an acknowledgement.
        const pos = parseConvPos(ev.pos);
        if (pos !== null && pos > (this.modelEventPos.get(sessionKey) ?? -1) && !/^[\s]*[</]/.test(ev.text)) {
          const ack = parseModelSwitchText(ev.text, ev.subtype);
          const safeModel = sanitizePlausibleModelId(ack?.model);
          if (ack && (safeModel || ack.thinking)) {
            this.modelEventPos.set(sessionKey, pos);
            if (this.observedModels.observe(agent, { currentModel: safeModel, currentThinking: ack.thinking })) this.publish();
          }
        }
      }
      if (ev.kind === "assistant_message" && !ev.partial && !ev.truncated && typeof ev.model === "string") {
        const pos = parseConvPos(ev.pos);
        const watermark = Math.max(
          this.turnModelEventPos.get(sessionKey) ?? -1,
          this.modelEventPos.get(sessionKey) ?? -1,
        );
        if (pos !== null && pos > watermark) {
          this.turnModelEventPos.set(sessionKey, pos);
          if (this.observedModels.reconcileTurnModel(agent, ev.model)) {
            this.modelReads.drop(this.modelReadKey(agent));
            this.publish();
          }
        }
      }
    }
    if (ev.kind === "tool_call") this.portal.inspectToolCallForPortal(agent, ev.name, ev.input);
    if (ev.kind === "turn_end" && agent.sessionKey === sessionKey &&
        agent.status === "working" && agent.harness.toLowerCase() === "antigravity") this.scheduleInteractionRescan(300);
  }

  private scheduleInteractionRescan(delayMs = 300): void {
    if (this.stopped) return;
    if (this.interactionRescanTimer) clearTimeout(this.interactionRescanTimer);
    this.interactionRescanTimer = setTimeout(() => {
      this.interactionRescanTimer = null;
      if (!this.stopped) void this.refreshScreenQueues();
    }, delayMs);
    this.interactionRescanTimer.unref?.();
  }

  private terminalPidSig(): string {
    return [...this.hc.terminals.values()]
      .map((t) => `${t.address}:${t.pid ?? ""}:${t.foreground?.pid ?? ""}:${t.foreground?.cwd ?? ""}:${t.cwd ?? ""}`)
      .sort()
      .join("|");
  }

  private computeAgentPortsSig(map: ReadonlyMap<string, AgentListeningPort[]>): string {
    return JSON.stringify(
      [...map.entries()]
        .filter(([, list]) => list.length > 0)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, list]) => [k, list.map((p) => [p.port, p.pid, p.protocol, p.title ?? "", p.source ?? ""])]),
    );
  }

  private schedulePortsRefresh(): void {
    if (this.stopped) return;
    if (this.portsDebounceTimer) clearTimeout(this.portsDebounceTimer);
    this.portsDebounceTimer = setTimeout(() => {
      this.portsDebounceTimer = null;
      void this.refreshListeningPorts();
    }, 500);
    this.portsDebounceTimer.unref?.();
  }

  private async refreshListeningPorts(): Promise<void> {
    if (this.stopped) return;
    if (this.portsInFlight) {
      this.portsRefreshQueued = true;
      return;
    }
    const live = this.agents.filter(a => !a.dormant);
    if (!live.length || this.hc.terminals.size === 0) {
      if (this.agentPortsByKey.size > 0) {
        this.agentPortsByKey.clear();
        this.agentPortsSig = "";
        this.publish();
      }
      return;
    }
    this.portsInFlight = true;
    this.portsRefreshQueued = false;
    try {
      const excludedPorts = new Set<number>([7311]);
      if (this.direct.port) excludedPorts.add(this.direct.port);
      const scanned = await scanAgentListeningPorts(live, this.hc.terminals, { excludedPorts, processTable: this.readProcessTable });
      const sig = this.computeAgentPortsSig(scanned);
      this.agentPortsByKey = scanned;
      if (sig !== this.agentPortsSig) {
        this.agentPortsSig = sig;
        this.publish();
      }
    } catch {
      // keep previous snapshot on transient ps/lsof failure
    } finally {
      this.portsInFlight = false;
      if (this.portsRefreshQueued && !this.stopped) {
        this.portsRefreshQueued = false;
        this.schedulePortsRefresh();
      }
    }
  }

  /** Collects live FD-supported agent PIDs for async macOS `lsof` session discovery. */
  private collectDarwinFdTargets(agents: readonly Agent[]): DarwinFdProbeTarget[] {
    const targets: DarwinFdProbeTarget[] = [];
    const seen = new Set<number>();
    for (const a of agents) {
      if (a.dormant || a.isShell || isExitedToShell(a)) continue;
      const h = harnessId(a.harness);
      if (!isFdSupportedHarness(h)) continue;
      const pid = (a.source === "hc" ? this.hc.terminals.get(a.localId)?.foreground?.pid : undefined) ?? a.programPid;
      if (!pid || !Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      targets.push({ pid, harness: h });
    }
    return targets;
  }

  /** Background non-blocking single-flight macOS FD session probe; triggers publish() at most once when a binding changes. */
  private refreshDarwinFdHints(agents: readonly Agent[], force = false): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const targets = this.collectDarwinFdTargets(agents);
    if (!targets.length) return Promise.resolve(false);
    if (this.darwinFdRefreshInFlight) {
      this.darwinFdRefreshPending = {
        agents,
        force: (this.darwinFdRefreshPending?.force ?? false) || force,
      };
      return this.darwinFdRefreshInFlight;
    }

    const runFlight = async (
      initialTargets: ReturnType<Host["collectDarwinFdTargets"]>,
      initialForce: boolean,
    ): Promise<boolean> => {
      let curTargets = initialTargets;
      let curForce = initialForce;
      let anyChanged = false;
      while (!this.stopped && curTargets.length > 0) {
        this.darwinFdRefreshPending = null;
        const changed = await this.sessionHints
          .refreshDarwinFds(curTargets, { force: curForce })
          .catch(() => false);
        if (changed && !this.stopped) {
          anyChanged = true;
          let bound = 0;
          const harnesses = new Set<string>();
          for (const t of curTargets) {
            if (t.harness) harnesses.add(t.harness);
            if (this.sessionHints.fdSession(t.harness, t.pid)) bound += 1;
          }
          this.note("info", "session.bind", "darwin lsof fd probe updated bindings", {
            targets: curTargets.length,
            bound,
            harnesses: [...harnesses].sort().join(","),
            force: curForce,
          });
          this.uniflo.clearNamedWait();
          this.publish();
        }
        const pending = this.darwinFdRefreshPending as { agents: readonly Agent[]; force: boolean } | null;
        if (!pending || this.stopped) break;
        const nextTargets = this.collectDarwinFdTargets(pending.agents);
        if (!shouldRunFollowupDarwinFdProbe(curTargets, nextTargets, pending.force)) break;
        curTargets = nextTargets;
        curForce = pending.force;
      }
      return anyChanged;
    };

    const flight = runFlight(targets, force).finally(() => {
      this.darwinLsofCooldown.markCompleted();
      if (this.darwinFdRefreshInFlight === flight) {
        this.darwinFdRefreshInFlight = null;
        this.darwinFdRefreshPending = null;
      }
    });
    this.darwinFdRefreshInFlight = flight;
    return flight;
  }

  private async probeUnboundAgentsNow(): Promise<void> {
    if (this.stopped || !this.sources.includes("uniflo")) return;
    const unbound = this.agents.filter(isUnboundLiveAgent);
    if (!unbound.length) return;
    const localProbes: Array<Promise<unknown>> = [this.refreshDarwinFdHints(unbound, true).catch(() => false), this.uniflo.refreshForBinding().catch(() => undefined)];
    this.uniflo.clearNamedWait();
    for (const a of unbound) {
      const pid = (a.source === "hc" ? this.hc.terminals.get(a.localId)?.foreground?.pid : undefined) ?? a.programPid;
      if (pid) { this.sessionHints.invalidatePid(pid); localProbes.push(this.sessionHints.refreshLocalHint(harnessId(a.harness), pid, { agentKey: a.key }).catch(() => false)); }
    }
    await Promise.all(localProbes);
    if (!this.stopped) this.publishNow();
  }

  private publishNow(): void {
    if (this.stopped) return;
    const prevAgents = this.agents;
    this.agents = this.collect();
    if (this.sources.includes("uniflo")) {
      const unboundCandidates: Array<{ agentKey: string; pid?: number; clearedAt?: number }> = [];
      for (const a of this.agents) {
        if (harnessId(a.harness) === "codex") void this.refreshCodexScreenHint(a);
        if (isUnboundLiveAgent(a)) {
          const pid = (a.source === "hc" ? this.hc.terminals.get(a.localId)?.foreground?.pid : undefined) ?? a.programPid;
          unboundCandidates.push({ agentKey: a.key, pid, clearedAt: a.sessionClearedAt });
        }
      }
      this.unboundBindEscalator.sync(unboundCandidates);
      if (!this.darwinLsofCooldown.shouldDefer(false)) void this.refreshDarwinFdHints(this.agents);
    }
    const published = this.modelHandoffs.project(this.agents, this.hc.terminals);
    this.reconcileStreams(prevAgents, published); this.transientAutoResume.observeAgents(published);
    if (this.sources.includes("hc")) {
      this.sessionRestorer.observe(this.hc.terminals, published);
    }
    const changed = measureHostStage("snapshotJSON", () => this.snapshotDiffer.hasChanged(published));
    if (!changed) return;
    this.send({ type: "agents", agents: published });
    const now = Date.now();
    const needsImmediateScan = this.agents.some((a) => {
      if (a.source !== "hc" || a.dormant || a.isShell || isExitedToShell(a)) return false;
      const sig = this.rawHcSig(a.localId, a);
      if (this.activeInteractionByAgent.get(a.key)?.rawSig === sig) return false;
      if (this.needsReviewBlockScan(a, sig) || isFalseBlockedCandidate(a)) return true;
      if (this.liveQuestionToolByAgent.has(a.key)) return true;
      if (a.status === "idle") {
        const lastRaw = this.lastRawStatusByAgent.get(a.key);
        if (
          lastRaw?.transitioned &&
          lastRaw.status === "idle" &&
          shouldRescanStartupIdleAgent({
            rawSig: sig,
            hasSessionKey: Boolean(a.sessionKey),
            turn: a.turn ?? 0,
            nowMs: now,
            recentSinceMs: lastRaw.changedAt,
            prevScan: this.scannedIdleSigByAgent.get(a.key),
          })
        ) {
          return true;
        }
      }
      return false;
    });
    if (needsImmediateScan) {
      void this.refreshScreenQueues();
    }
  }

  // -------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) {
      const prevWs = this.ws;
      this.ws = null; this.welcomedSocket = null;
      this.replacedRecovery.clearStableTimer();
      detachPreviousRelaySocket(prevWs);
    }
    const { server, token } = this.opts.config;
    const url = `${server.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/ws`;
    // A handshake that never gets an answer must not wait forever either.
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 15_000 });
    this.ws = ws;
    this.welcomedSocket = null;
    // Tolerate 1 transient missed ping on weak uplinks and guard against local event-loop/sleep timer overruns.
    const heartbeatGuard = new RelayHeartbeatGuard(this.heartbeatMs);
    const beat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const decision = heartbeatGuard.onTick({ localStall: this.heartbeatMs >= 5_000 && this.loadCtrl.pressure === "critical" });
      if (decision.action === "terminate") {
        this.log("relay stopped answering, reconnecting");
        ws.terminate();
        return;
      }
      ws.ping();
    }, this.heartbeatMs);
    ws.on("pong", () => { heartbeatGuard.onInbound(); });
    ws.on("open", () => {
      heartbeatGuard.onOpen();
      this.reconnectAttempt = 0;
      const rawSock = (ws as unknown as { _socket?: { setNoDelay?: (b: boolean) => void; setKeepAlive?: (b: boolean, ms: number) => void } })._socket;
      if (rawSock && typeof rawSock.setNoDelay === "function") rawSock.setNoDelay(true);
      if (rawSock && typeof rawSock.setKeepAlive === "function") rawSock.setKeepAlive(true, 15_000);
      this.log(`connected to ${server}`);
      this.hello();
      this.snapshotDiffer.reset();
      this.publishNow();
      // What happened while the link was down goes up first.
      this.flushLogs();
    });
    ws.on("message", (data) => {
      heartbeatGuard.onInbound();
      let f: ServerFrame;
      try {
        const parsed = JSON.parse(data.toString()) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        f = parsed as ServerFrame;
      } catch {
        return;
      }
      if (f.type === "welcome") {
        if (this.ws !== ws || !f.device || typeof f.device.id !== "string") return;
        const refresh = f.device.kind === "host" && this.welcomedSocket !== ws;
        if (f.device.kind === "host") {
          this.welcomedSocket = ws;
          this.relaySupportsBinaryPortal = Boolean(f.binaryPortal);
          this.webrtc.setRelayStunUrls(f.relayStunUrls); this.directP2p.setRelayStunUrls(f.relayStunUrls);
          this.replacedRecovery.noteWelcomed(() => !this.stopped && this.welcomedSocket === ws, this.opts.replacedStableResetMs);
        }
        const changed = this.deviceId !== f.device.id;
        this.deviceId = f.device.id;
        if (changed) this.direct.publishLocalBootstrap(); if (this.welcomeWaiter?.ws === ws) { const w = this.welcomeWaiter; this.welcomeWaiter = null; w.resolve(); }
        this.recordRelayRelease(pickNewerSemver(f.latestRelease, f.serverVersion));
        if (refresh) this.refreshConnectedTools();
      } else if (f.type === "release_update") { this.recordRelayRelease(f.version); }
      else if (f.type === "rpc") void this.handleRpc(f, f.method === "host.migrateServer" ? (x) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(x)); } : undefined);
      else if (f.type === "stream_subscribe") void this.handleStreamSubscribe(f);
      else if (f.type === "stream_unsubscribe") this.stopStream(f.id);
      else if (f.type === "snapshot") {
        const devs = Array.isArray(f.devices) ? f.devices : [];
        const ags = Array.isArray(f.agents) ? f.agents : [];
        this.devices = new Map(devs.map((d) => [d.id, d]));
        this.remoteAgents = new Map();
        // H2: O(A) ingestion instead of O(A^2) spread-copy per agent.
        for (const a of ags) {
          let list = this.remoteAgents.get(a.deviceId);
          if (!list) {
            list = [];
            this.remoteAgents.set(a.deviceId, list);
          }
          list.push(a);
        }
      } else if (f.type === "device") {
        if (f.device && typeof f.device.id === "string") this.devices.set(f.device.id, f.device);
      } else if (f.type === "device_removed") {
        this.devices.delete(f.id);
        this.remoteAgents.delete(f.id);
        const revokedDirect = this.direct.revokeDevice(f.id) + this.directP2p.revokeDevice(f.id) + this.webrtc.revokeDevice(f.id);
        if (revokedDirect > 0) this.log(`revoked ${revokedDirect} active direct/UDP/WebRTC link(s) for removed device ${f.id}`);
      } else if (f.type === "agents") this.remoteAgents.set(f.deviceId, f.agents);
      else if (f.type === "rpc_result") {
        const c = this.calls.get(f.id);
        if (!c) return;
        clearTimeout(c.timer);
        this.calls.delete(f.id);
        if (f.error) c.reject(new Error(`${f.error.code}: ${f.error.message}`));
        else c.resolve(f.result);
      }
      else if (f.type === "error") this.log(`relay error: ${f.error?.message ?? "unknown"}`);
    });
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 401 && !this.migratingServer) { this.log("relay rejected this computer's token (revoked?). Run `herdr-pocket login` again."); this.stopped = true; } else this.log(`relay answered ${res.statusCode}`);
      if (this.welcomeWaiter?.ws === ws) { const w = this.welcomeWaiter; this.welcomeWaiter = null; w.reject(new Error(`relay answered ${res.statusCode ?? 0}`)); }
      // With this listener attached, `ws` no longer aborts the handshake on its own: a 502 from
      // the proxy while the relay restarted left the socket connecting forever, never retrying.
      ws.terminate();
    });
    ws.on("close", (code, reasonBuf) => {
      clearInterval(beat); if (this.welcomeWaiter?.ws === ws) { const w = this.welcomeWaiter; this.welcomeWaiter = null; w.reject(new Error(`relay closed (${code})`)); }
      if (this.ws !== ws) return;
      this.ws = null; this.welcomedSocket = null; this.replacedRecovery.clearStableTimer(); this.failAllCalls("offline: relay connection closed"); this.stopStreams((id) => !this.streamReply.has(id)); if (this.migratingServer) return;
      const closeReason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8").trim() : String(reasonBuf ?? "").trim();
      if (code === HOST_WS_CLOSE_REPLACED_CODE) {
        this.replacedRecovery.handleClose({
          closeReason, bootstrapPath: this.opts.directBootstrapPath, isPidAlive: this.opts.isPidAlive,
          delaysMs: this.opts.replacedRecoveryDelaysMs, isStopped: () => this.stopped, log: (m) => this.log(m),
          stopHost: () => { this.stopped = true; }, onReplaced: this.opts.onReplaced,
          scheduleReconnect: (ms, fn) => {
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; fn(); }, ms);
            this.reconnectTimer.unref?.();
          },
          reconnect: () => this.connect(),
        });
        return;
      } else if (code === 4001) {
        this.log("this computer was removed from the relay. Run `herdr-pocket login` to pair again.");
        this.stopped = true;
      }
      if (this.stopped) return;
      const delayMs = computeJitteredBackoff(500, this.reconnectAttempt, 30_000);
      this.reconnectAttempt += 1;
      this.log(`disconnected, retrying in ${(delayMs / 1000).toFixed(1)}s`);
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delayMs);
      this.reconnectTimer.unref?.();
    });
    ws.on("error", () => {});
  }

  /** Local-only service probe. Never publish the PID or installation path to a viewer. */
  async upgradeHealth() {
    const info = this.opts.allow?.length
      ? await this.handlers["host.info"]({}, this.deviceId)
      : await this.callLocal("host.info", {});
    const reasons = this.activeWorkReasons();
    if (this.toolUpdater.hasComponentWork()) reasons.push("tool_update:component");
    return {
      ok: !this.stopped && info.version === HOSTD_VERSION,
      version: HOSTD_VERSION,
      release: `releases/${basename(APP_ROOT)}`,
      deviceId: this.deviceId,
      pid: process.pid,
      relayReady: this.connected && this.ws === this.welcomedSocket,
      busy: reasons.length > 0,
      busyReasons: reasons,
    };
  }

  /**
   * Returns deterministic live reasons blocking idle automatic/fleet updates.
   * Only real active work counts: actively working agents, PTY/send/wake operations,
   * active file uploads, or live in-flight browser/CU/portal/ACP/action-chain control RPCs.
   * Idle/blocked (waiting-for-input) agents, idle resident AI Browser spaces, passive portal preview
   * watchers, and idle/stoppedPermanent CU sessions are NEVER included.
   */
  activeWorkReasons(): string[] {
    const reasons: string[] = [];
    if (this.creatingPtys > 0) reasons.push(`pty:creating(${this.creatingPtys})`);
    if (this.sendQueues.size > 0) reasons.push(`terminal:sending(${this.sendQueues.size})`);
    if (this.waking.size > 0) reasons.push(`session:waking(${this.waking.size})`);
    const workingAgents = this.agents.filter((agent) => agent.status === "working").length;
    if (workingAgents > 0) reasons.push(`agent:working(${workingAgents})`);
    if (this.activeUploadRpcs > 0 || this.chunkedPut.hasActiveUploads()) reasons.push("upload:active");
    if (this.activeControlRpcs > 0) {
      if (this.activeControlRpcMethods.size > 0) {
        for (const [method, count] of this.activeControlRpcMethods) {
          if (count > 0) reasons.push(`control_rpc:${method}`);
        }
      } else {
        reasons.push(`control_rpc:active(${this.activeControlRpcs})`);
      }
    }
    return reasons;
  }

  private hasActiveWork(): boolean {
    return this.activeWorkReasons().length > 0;
  }

  private async busyForUpdate(id: HostToolId): Promise<boolean> {
    if (this.stopped || this.hasActiveWork()) return true;
    if (id === "herdr") return this.herdr.panes.length > 0 || await this.herdr.available(true) || this.hasActiveWork();
    if (id === "app") {
      try {
        await this.app.ls(true);
        return true;
      } catch (error) {
        return !(error instanceof NoDesktopApp || isHerdrWindowClosedError(error)) || this.hasActiveWork();
      }
    }
    return false;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Calls a method on another computer through the relay, or directly on this host when `to === this.deviceId`. */
  call<M extends RpcMethod>(to: string, method: M, params: RpcMethods[M]["params"], timeoutMs = 35_000): Promise<RpcMethods[M]["result"]> {
    if (to === this.deviceId) {
      return this.callLocal(method, params);
    }
    if (!this.connected) return Promise.reject(new Error("offline: not connected to the relay"));
    const id = `h${++this.callSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ type: "rpc", id, to, method, params });
    });
  }

  /** Invokes a local RPC handler directly on this host without requiring Relay connectivity. */
  async callLocal<M extends RpcMethod>(method: M, params: RpcMethods[M]["params"]): Promise<RpcMethods[M]["result"]> {
    let out: { result?: unknown; error?: RpcError } | null = null;
    await this.handleRpc(
      { type: "rpc", id: `local-${++this.callSeq}`, from: this.deviceId, method, params },
      (reply) => {
        if (reply.type === "rpc_result") out = { result: reply.result, error: reply.error };
      },
    );
    if (!out) throw new Error(`local rpc ${method} returned no reply`);
    const resolved = out as { result?: unknown; error?: RpcError };
    if (resolved.error) throw new Error(`${resolved.error.code}: ${resolved.error.message}`);
    return resolved.result as RpcMethods[M]["result"];
  }

  private send(f: ClientFrame): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const json = measureHostStage("sendJSON", () => JSON.stringify(f));
    // H2: UTF-8 is at most 3 bytes per UTF-16 code unit, so skip Buffer.byteLength scan on normal frames.
    const bytes = json.length * 3 <= MAX_WS_PAYLOAD_BYTES ? json.length : Buffer.byteLength(json);
    if (bytes > MAX_WS_PAYLOAD_BYTES) {
      this.note("warn", "relay", `outbound ${f.type} frame too large (${bytes} bytes); blocked to prevent 1009`);
      if (f.type === "rpc_result") {
        this.ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: f.id,
            error: { code: "bad_request", message: "响应数据过大，请改用直连或分片传输" },
          } satisfies ClientFrame),
        );
      }
      return;
    }
    // Mirror Relay's `shouldBypassWsCompression`: pre-compressed portal frames & large base64 RPC chunks bypass perMessageDeflate.
    const bypassDeflate =
      (f.type === "stream_event" && json.length >= 1024 && (f.event as { kind?: unknown } | null | undefined)?.kind === "portal_frame") ||
      (f.type === "rpc_result" && json.length >= 4096 && Boolean(f.result && typeof f.result === "object" && (typeof (f.result as { base64?: unknown }).base64 === "string" || typeof (f.result as { frame?: { data?: unknown } }).frame?.data === "string")));
    if (bypassDeflate) this.ws.send(json, { compress: false }); else this.ws.send(json);
  }

  // -------------------------------------------------------------------------

  private async handleRpc(f: Extract<ServerFrame, { type: "rpc" }>, reply: (x: ClientFrame) => void = (x) => this.send(x)): Promise<void> {
    const t0 = Date.now();
    const omitPayload = privateRpcPayload(f.method);
    const logParams = omitPayload ? undefined : f.params;
    const upload = UPLOAD_RPCS.has(f.method);
    const controlWork = CONTROL_WORK_RPCS.has(f.method) && (
      f.method !== "portal.input" ||
      ((f.params as { input?: { type?: string } } | undefined)?.input?.type !== "ack")
    );
    if (upload) this.activeUploadRpcs++;
    const endForegroundRpc = FOREGROUND_INTERACTIVE_RPCS.has(f.method) ? (this.loadCtrl?.beginForegroundRpc() ?? null) : null;
    if (controlWork) {
      this.activeControlRpcs++;
      this.activeControlRpcMethods.set(f.method, (this.activeControlRpcMethods.get(f.method) ?? 0) + 1);
    }
    try {
      const allow = this.opts.allow ?? [];
      if (allow.length && !allow.includes(f.from)) throw new RpcFailure("forbidden", "这台电脑没有授权给你");
      // A chat-only caller must never fall through to literal shell input.
      let method: string = f.method;
      if (method === "agent.send") {
        this.writable();
        const target = this.resolve((f.params as { agent?: string } | undefined)?.agent);
        if (target.isShell || target.exitedToShell || !isKnownAgentHarness(target.harness)) {
          throw new RpcFailure("conflict", "目标终端没有可接收消息的会话");
        }
        method = "terminal.send";
      }
      const handler = Object.hasOwn(this.handlers, method)
        ? (this.handlers as Record<string, Handler<any> | undefined>)[method]
        : undefined;
      if (!handler) throw new RpcFailure("unsupported", `unknown method ${f.method}`);
      const result = await handler((f.params ?? {}) as never, f.from);
      reply({ type: "rpc_result", id: f.id, result });
      const ms = Date.now() - t0;
      this.rpcPerf?.record({ method: f.method, ms, ok: true, pressure: this.loadCtrl?.pressure ?? "normal", fgRpcs: this.loadCtrl?.foregroundRpcs ?? 0 });
      if (MUTATING.has(f.method) || MUTATING.has(method)) {
        const inp = f.method === "portal.input" ? (f.params as { input?: { type?: string; action?: string } } | undefined)?.input : undefined;
        const quietPortalTick = inp?.type === "ack" || inp?.type === "wheel" || (inp?.type === "pointer" && (inp.action === "move" || inp.action === "drag"));
        if (!quietPortalTick) {
          this.note("info", "rpc", `${f.method} from ${this.who(f.from)} ok`, { ...(callSummary(logParams, omitPayload ? undefined : result) ?? {}), ms });
        }
      } else if (!QUIET_READ_RPCS.has(f.method)) {
        const warnMs = f.method === "webrtc.offer" ? WEBRTC_OFFER_WARN_THRESHOLD_MS : READ_RPC_WARN_THRESHOLD_MS;
        const level: LogLevel = ms >= warnMs ? "warn" : ms >= 200 ? "info" : "debug";
        this.note(level, "rpc.read", `${f.method} from ${this.who(f.from)} ok (${ms}ms)`, { ...(callSummary(logParams) ?? {}), ms });
      } else if (ms >= (f.method === "webrtc.offer" ? WEBRTC_OFFER_WARN_THRESHOLD_MS : READ_RPC_WARN_THRESHOLD_MS)) {
        this.note("warn", "rpc.read", `${f.method} from ${this.who(f.from)} slow (${ms}ms)`, { ...(callSummary(logParams) ?? {}), ms });
      }
    } catch (e) {
      const error = safePrivateRpcError(f.method, f.params, classifyRpcHandlerError(e));
      reply({ type: "rpc_result", id: f.id, error });
      const portalInputType = f.method === "portal.input" ? (f.params as { input?: { type?: string } } | undefined)?.input?.type : undefined;
      const quiet = (error.code === "not_found" && (!MUTATING.has(f.method) || portalInputType === "ack" || portalInputType === "config")) || (e instanceof SessionReadFailure && e.duplicate);
      const errMs = Date.now() - t0;
      this.rpcPerf?.record({ method: f.method, ms: errMs, ok: false, pressure: this.loadCtrl?.pressure ?? "normal", fgRpcs: this.loadCtrl?.foregroundRpcs ?? 0 });
      if (!quiet) {
        this.note(error.code === "internal" ? "error" : "warn", "rpc", `${f.method} from ${this.who(f.from)} failed: ${error.code}${omitPayload ? "" : ": " + error.message}`, {
          ...(callSummary(logParams) ?? {}), ms: errMs,
        });
      }
    } finally {
      endForegroundRpc?.();
      if (upload) this.activeUploadRpcs--;
      if (controlWork) {
        this.activeControlRpcs--;
        const left = (this.activeControlRpcMethods.get(f.method) ?? 1) - 1;
        if (left <= 0) this.activeControlRpcMethods.delete(f.method);
        else this.activeControlRpcMethods.set(f.method, left);
      }
    }
  }

  /** Non-coalescing TCP/WS portal stream backpressure ceilings; Relay fallback caps strictly at 128 KiB. */
  private static readonly PORTAL_JSON_STREAM_BACKPRESSURE_BYTES = 256 * 1024;
  private static readonly PORTAL_RELAY_BACKPRESSURE_BYTES = 128 * 1024;

  private sendStream(id: string, event: unknown): void {
    const ev = event as { kind?: string; seq?: number } | null;
    if (ev?.kind === "portal_frame") {
      const pf = event as PortalFramePayload & { kind: "portal_frame" };
      const isFirstForStream = this.streamSentPortalFrame ? !this.streamSentPortalFrame.has(id) : (pf.seq ?? 0) <= 1;
      const binTarget = this.streamReplyBinary?.get(id);
      if (binTarget) {
        if (!isFirstForStream && (pf.seq ?? 0) > 1 && !binTarget.coalescing) {
          const peerBuf = this.streamPeerBufferedBytes?.get(id);
          const buffered = peerBuf ? peerBuf() : (this.ws?.bufferedAmount ?? 0);
          if ((peerBuf && buffered > 512 * 1024) || (!peerBuf && buffered > Host.PORTAL_RELAY_BACKPRESSURE_BYTES)) {
            if (pf.mime === "video/h264" || pf.mime === "video/hevc") this.portal?.markStreamNeedsKeyframe?.(id);
            return;
          }
        }
        const imageBytes = pf.rawBytes ?? (pf.data ? Buffer.from(pf.data, "base64") : undefined);
        if (imageBytes?.byteLength) {
          const isVideo = pf.mime === "video/h264" || pf.mime === "video/hevc";
          if (isVideo) {
            binTarget.send(
              encodePortalVideoFrame({
                streamId: binTarget.wireId,
                portalId: pf.portalId,
                codec: pf.codec ?? portalMimeToCodec(pf.mime),
                keyframe: Boolean(pf.keyframe),
                lengthPrefixed: pf.streamFormat === "avcc" || pf.streamFormat === "hvcc",
                srgb: true,
                refinement: Boolean(pf.refinementPass && pf.refinementPass > 0),
                qpHint: pf.qpHint ?? 0,
                seq: pf.seq,
                width: pf.width,
                height: pf.height,
                logicalWidth: pf.logicalWidth ?? pf.width,
                logicalHeight: pf.logicalHeight ?? pf.height,
                timestampUs: pf.captureUs ?? pf.at * 1_000,
                payload: imageBytes,
              }),
            );
          } else {
            const { kind: _k, data: _d, rawBytes: _r, ...restMeta } = pf;
            const meta: PortalBinaryFrameMeta = { ...restMeta, byteLength: imageBytes.byteLength };
            binTarget.send(encodeBinaryPortalStreamFrame(binTarget.wireId, meta, imageBytes));
          }
          this.streamSentPortalFrame?.add(id);
          return;
        }
      }
      if (!isFirstForStream && (pf.seq ?? 0) > 1) {
        const peerBuf = this.streamPeerBufferedBytes?.get(id);
        const buffered = peerBuf ? peerBuf() : (this.ws?.bufferedAmount ?? 0);
        if (buffered > (peerBuf ? Host.PORTAL_JSON_STREAM_BACKPRESSURE_BYTES : Host.PORTAL_RELAY_BACKPRESSURE_BYTES)) return;
      }
      if (pf.rawBytes !== undefined) {
        const { rawBytes, ...jsonEv } = pf;
        if (!jsonEv.data && rawBytes.byteLength > 0) {
          jsonEv.data = portalBase64(rawBytes);
        }
        if (jsonEv.byteLength === undefined) jsonEv.byteLength = rawBytes.byteLength;
        const frame: ClientFrame = { type: "stream_event", id, event: jsonEv };
        const reply = this.streamReply?.get(id);
        if (reply) reply(frame);
        else this.send(frame);
        this.streamSentPortalFrame?.add(id);
        return;
      }
      this.streamSentPortalFrame?.add(id);
    }
    const frame: ClientFrame = { type: "stream_event", id, event };
    const reply = this.streamReply.get(id);
    if (reply) reply(frame);
    else this.send(frame);
  }

  /** Combines this host's own local agents with remote hosts' agents (Relay no longer self-echoes `agents`). */
  stateAgents(): Agent[] {
    const out: Agent[] = [...this.agents];
    for (const [devId, list] of this.remoteAgents.entries()) {
      if (devId === this.deviceId) continue;
      for (const a of list) out.push(a);
    }
    return out;
  }

  private static readonly PEER_SENT_TARGET_CACHE_MAX = 512;
  private static readonly SPATIAL_RECEIPT_CACHE_MAX = 256;
  private static readonly SPATIAL_CAS_MAX_ATTEMPTS = 3;

  private async readHerdrDocWithVersion(): Promise<{ doc: HerdrDoc; version: number } | null> {
    const live = await this.hc.docGet("herdr-app").catch(() => null);
    const raw = live ?? this.app.readHerdrDocFromDisk();
    if (!raw || !raw.value || typeof raw.value !== "object" || !Array.isArray((raw.value as HerdrDoc).spaces)) {
      return null;
    }
    const version = Number(raw.version ?? 0);
    return { doc: raw.value as HerdrDoc, version: Number.isFinite(version) ? version : 0 };
  }

  private resolveSplitHarness(rawHarness: string | undefined, selfHarness: string): { id: string; argv: string[] } {
    const cleaned = rawHarness?.trim();
    if (!cleaned || cleaned.toLowerCase() === "shell") {
      return { id: "shell", argv: [] };
    }
    const requested = cleaned.toLowerCase() === "self" ? selfHarness.trim() : cleaned;
    const lower = requested.toLowerCase();
    const aliases: Record<string, string> = {
      "claude-code": "claude",
      "gemini-cli": "gemini",
      agy: "antigravity",
      mcode: "minimax",
      mimo: "mimocode",
      zsh: "shell",
      bash: "shell",
      sh: "shell",
      fish: "shell",
      pwsh: "shell",
      powershell: "shell",
      cmd: "shell",
    };
    const canonical = aliases[lower] ?? lower;
    const launcher = LAUNCHERS.find(
      (l) => l.id.toLowerCase() === canonical || (l.argv[0] && l.argv[0].toLowerCase() === canonical),
    );
    if (!launcher) {
      throw new SpatialControlError(
        SPATIAL_ERROR_CODES.UNKNOWN_HARNESS,
        `UNKNOWN_HARNESS: unsupported --harness "${cleaned}". Nothing changed.`,
        { changed: false, next: ["hrp split --help"] },
      );
    }
    return { id: launcher.id, argv: launcherArgv(launcher.id) };
  }

  private buildLocalAgentByLocalMap(): Map<string, Agent> {
    const map = new Map<string, Agent>();
    for (const a of this.agents) {
      if (a.source === "hc") map.set(a.localId, a);
    }
    for (const a of this.agents) {
      if (!map.has(a.localId)) map.set(a.localId, a);
    }
    return map;
  }

  private rememberSpatialReceipt(
    key: string,
    entry: {
      fingerprint: string;
      stage: "spawning" | "committed";
      createdTerminals: Array<{ terminalId: string; paneId: string; harness: string }>;
      receipt?: Record<string, unknown>;
    },
  ): void {
    if (!this.spatialReceipts.has(key) && this.spatialReceipts.size >= Host.SPATIAL_RECEIPT_CACHE_MAX) {
      const oldest = this.spatialReceipts.keys().next().value;
      if (oldest !== undefined) this.spatialReceipts.delete(oldest);
    }
    this.spatialReceipts.set(key, entry);
  }

  private async locateSelf(hint: SelfHint, writing = false, ticketed = false): Promise<Agent> {
    let refreshed = false;
    if ((hint.generation || hint.nativeSession) && !this.sessionBindings.hasSubject(hint, this.agents)) { await this.refreshHcAgentsOnce(); refreshed = true; }
    const attempt = async () => {
      const foregroundPid = this.sessionBindings.daemonForegroundPid(hint, this.agents, this.deviceId, this.hc.terminals);
      const processes = hint.pid ? await this.readProcessTable(hint.pid, foregroundPid) : undefined;
      return this.sessionBindings.locate({ hint, writing, ticketed, deviceId: this.deviceId, agents: this.agents, terminals: this.hc.terminals, processes, paneTerminals: hint.pane ? this.herdr.agents.filter(a => a.pane_id === hint.pane).map(a => a.terminal_id) : undefined });
    };
    try { return await attempt(); } catch (err) {
      if (!refreshed && err instanceof SpatialControlError && err.code === SPATIAL_ERROR_CODES.UNBOUND_INSTANCE) { await this.refreshHcAgentsOnce(); return attempt(); }
      throw err;
    }
  }

  private async handleReadThreadControl(req: {
    target?: string;
    pointer?: string;
    maxBytes?: number;
    before?: string;
  }) {
    const rawPointer = req.pointer ?? (isThreadPointer(req.target) ? req.target : undefined);
    const parsedCursor = parseThreadCursor(req.before);
    const upstreamBefore = parsedCursor?.kind === "raw" ? parsedCursor.raw : parsedCursor?.upstreamBefore;
    const anchorEventId = parsedCursor?.kind === "event" || parsedCursor?.kind === "message" ? parsedCursor.eventId : undefined;

    let targetDeviceId: string;
    let targetAgentKey: string;
    let pinnedSessionKey: string | null = null;

    if (rawPointer) {
      const decoded = decodeThreadPointer(rawPointer);
      targetDeviceId = decoded.deviceId;
      targetAgentKey = decoded.agentKey;
      pinnedSessionKey = decoded.sessionKey;
    } else {
      const rawTarget = req.target?.trim();
      if (!rawTarget) {
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
          "THREAD_VIEW_REQUIRED: pass a thread pointer or <device>/<agent> --view thread.",
          { changed: false, next: ["hrp where --json", "hrp agents list --json"] },
        );
      }
      const parsed = parseAgentKey(rawTarget);
      if (parsed) {
        targetDeviceId = parsed.deviceId;
        targetAgentKey = rawTarget;
      } else {
        const slash = rawTarget.lastIndexOf("/");
        if (slash <= 0 || slash === rawTarget.length - ONE_PANE) {
          throw new SpatialControlError(
            SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
            `THREAD_VIEW_REQUIRED: expected a thread pointer or <device>/<agent>, got "${rawTarget}".`,
            { changed: false, next: ["hrp where --json", "hrp agents list --json"] },
          );
        }
        const devHint = rawTarget.slice(0, slash);
        const localPart = rawTarget.slice(slash + ONE_PANE);
        const matchedDev =
          devHint === this.deviceId || devHint === this.opts.config.name
            ? { id: this.deviceId }
            : [...this.devices.values()].find((d) => d.id === devHint || d.name === devHint);
        if (!matchedDev) {
          throw new SpatialControlError(
            SPATIAL_ERROR_CODES.THREAD_UNAVAILABLE,
            `THREAD_UNAVAILABLE: device "${devHint}" is not available.`,
            { changed: false, next: ["hrp devices --json"] },
          );
        }
        targetDeviceId = matchedDev.id;
        targetAgentKey = `${targetDeviceId}/${localPart.includes(":") ? localPart : `hc:${localPart}`}`;
      }
    }

    if (targetDeviceId === this.deviceId) {
      const liveAgent = this.agents.find((a) => a.key === targetAgentKey);
      if (!liveAgent) {
        throw new SpatialControlError(
          pinnedSessionKey ? SPATIAL_ERROR_CODES.THREAD_SESSION_ROTATED : SPATIAL_ERROR_CODES.THREAD_UNAVAILABLE,
          pinnedSessionKey
            ? "THREAD_SESSION_ROTATED: pinned thread target is no longer accessible."
            : "THREAD_UNAVAILABLE: target agent is not active on this host.",
          { changed: false, next: ["hrp where --json"] },
        );
      }
      if (pinnedSessionKey) {
        if (!liveAgent.sessionKey || liveAgent.sessionKey !== pinnedSessionKey) {
          throw new SpatialControlError(
            SPATIAL_ERROR_CODES.THREAD_SESSION_ROTATED,
            "THREAD_SESSION_ROTATED: target session changed or is unavailable; refusing to follow a rotated session.",
            { changed: false, next: ["hrp where --json"] },
          );
        }
      } else if (!liveAgent.sessionKey) {
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.THREAD_UNAVAILABLE,
          "THREAD_UNAVAILABLE: target agent has no active conversation thread.",
          { changed: false, next: [`hrp agents read ${liveAgent.key}`] },
        );
      }

      const sessionKey = pinnedSessionKey ?? liveAgent.sessionKey!;
      const owner = sessionOwner(liveAgent);
      const recipient = peerRef(liveAgent);
      const { page, effectiveBefore } = await fetchThreadPageWithAnchorSeek({
        initialBefore: upstreamBefore, anchorEventId,
        fetchPage: async (before) => {
          const raw = await this.readSessionPage(sessionKey, THREAD_READ_DEFAULT_FETCH_LIMIT, before);
          return { ...raw, events: raw.events.flatMap((e) => this.peerTimeline.projectMany(e, recipient, (k, id) => this.resolvePeerSender(k, id))) };
        },
        hasAnchor: (pg, id) => pg.events.some((e) => e.id === id),
      });
      const current = this.agents.find(a => a.key === targetAgentKey);
      if (!current || sessionOwner(current) !== owner) {
        throw new SpatialControlError(SPATIAL_ERROR_CODES.THREAD_SESSION_ROTATED, "THREAD_SESSION_ROTATED: thread changed during read.", { changed: false, next: ["hrp where --json"] });
      }
      const threadPointer = encodeThreadPointer({ deviceId: this.deviceId, agentKey: liveAgent.key, sessionKey });
      return formatBudgetedThreadEvents({
        sessionRef: { deviceId: this.deviceId, agentKey: liveAgent.key, sessionKey, harness: liveAgent.harness, ...(liveAgent.name ?? liveAgent.title ? { title: liveAgent.name ?? liveAgent.title } : {}), threadPointer },
        rawEvents: page.events, hasMoreUpstream: page.more, upstreamNextBefore: page.nextBefore, upstreamBefore: effectiveBefore, maxBytes: req.maxBytes, before: req.before, trustedProjected: true,
      });
    }

    const { page: remoteRes, effectiveBefore: remoteEffectiveBefore } = await fetchThreadPageWithAnchorSeek({
      initialBefore: upstreamBefore, anchorEventId,
      fetchPage: (before) => this.call(targetDeviceId, "session.events", { agent: targetAgentKey, limit: THREAD_READ_DEFAULT_FETCH_LIMIT, ...(before ? { before } : {}) }) as Promise<{ sessionKey: string | null; events: ConvEvent[]; more: boolean; nextBefore: string | null }>,
      hasAnchor: (pg, id) => Array.isArray(pg?.events) && pg.events.some((e) => e.id === id),
    });

    if (pinnedSessionKey) {
      if (!remoteRes?.sessionKey || remoteRes.sessionKey !== pinnedSessionKey) {
        throw new SpatialControlError(SPATIAL_ERROR_CODES.THREAD_SESSION_ROTATED, "THREAD_SESSION_ROTATED: pinned remote session changed or is unavailable; refusing to follow a rotated session.", { changed: false, next: ["hrp agents list --json"] });
      }
    } else if (!remoteRes?.sessionKey) {
      throw new SpatialControlError(SPATIAL_ERROR_CODES.THREAD_UNAVAILABLE, "THREAD_UNAVAILABLE: remote agent has no active conversation thread.", { changed: false, next: [`hrp agents read ${targetAgentKey}`] });
    }
    const remoteAgent = this.remoteAgents.get(targetDeviceId)?.find((a) => a.key === targetAgentKey);
    const sessionKey = pinnedSessionKey ?? remoteRes.sessionKey!;
    const threadPointer = encodeThreadPointer({ deviceId: targetDeviceId, agentKey: targetAgentKey, sessionKey });
    return formatBudgetedThreadEvents({
      sessionRef: { deviceId: targetDeviceId, agentKey: targetAgentKey, sessionKey, harness: remoteAgent?.harness ?? "agent", ...(remoteAgent?.name ?? remoteAgent?.title ? { title: remoteAgent.name ?? remoteAgent.title } : {}), threadPointer },
      rawEvents: Array.isArray(remoteRes.events) ? remoteRes.events : [], hasMoreUpstream: Boolean(remoteRes.more), upstreamNextBefore: remoteRes.nextBefore ?? null, upstreamBefore: remoteEffectiveBefore, maxBytes: req.maxBytes, before: req.before, trustedProjected: true,
    });
  }

  private async handleSpatialTabMutation(
    action: "split" | "rebalance",
    self: Agent,
    req: {
      panes?: number;
      harness?: string;
      grid?: string;
      dryRun?: boolean;
      requestId?: string;
    },
  ) {
    const requestId = req.requestId?.trim() || undefined;
    const caller = peerRef(self);
    const fingerprint = JSON.stringify({
      caller, action,
      panes: req.panes ?? null,
      harness: req.harness ?? null,
      grid: req.grid ?? null,
      dryRun: Boolean(req.dryRun),
    });
    const receiptKey = requestId ? `${self.key}\0${action}\0${requestId}` : null;
    const existingReceipt = receiptKey ? this.spatialReceipts.get(receiptKey) : undefined;
    if (existingReceipt?.stage === "committed" && existingReceipt.receipt) {
      if (existingReceipt.fingerprint !== fingerprint) {
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.STALE_LAYOUT,
          `STALE_LAYOUT: requestId "${requestId}" was already committed with different parameters. Nothing changed.`,
          { changed: false, next: ["hrp where --json"] },
        );
      }
      return { ...existingReceipt.receipt, replayed: true };
    }

    const docEntry = await this.readHerdrDocWithVersion();
    assertStillBound(caller, this.agents);
    if (!docEntry) {
      throw new SpatialControlError(
        SPATIAL_ERROR_CODES.UNBOUND_INSTANCE,
        "UNBOUND_INSTANCE: herdr-app layout document is unavailable; nothing changed.",
        { changed: false, next: ["hrp where --json"] },
      );
    }

    const bound = findBoundTabInHerdrDoc(docEntry.doc, self.localId);
    if (!bound) {
      throw new SpatialControlError(
        SPATIAL_ERROR_CODES.UNBOUND_INSTANCE,
        `UNBOUND_INSTANCE: caller terminal "${self.localId}" is not bound to any tab in the layout document; nothing changed.`,
        { changed: false, next: ["hrp where --json"] },
      );
    }

    const boundSpaceId = bound.space.id;
    const boundTabId = bound.tab.id;
    const beforeRevision = docEntry.version;

    // Validate rebalanceability, grid syntax, target pane count, and harness BEFORE spawning anything.
    const existingUnits = extractRebalanceableTabUnits(bound.tab.root);
    const existingCount = existingUnits.length;
    const explicitGrid = req.grid ? parseGridSpec(req.grid) : undefined;

    let targetTotal: number;
    let deltaToCreate: number;
    if (action === "rebalance") {
      targetTotal = existingCount;
      deltaToCreate = 0;
    } else if (req.panes !== undefined) {
      if (!Number.isInteger(req.panes) || req.panes < ONE_PANE || req.panes > MAX_SPLIT_PANES) {
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
          `GRID_SIZE_MISMATCH: --panes must be an integer between ${ONE_PANE} and ${MAX_SPLIT_PANES}. Nothing changed.`,
          { changed: false, next: ["hrp split --help"] },
        );
      }
      if (req.panes < existingCount) {
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
          `GRID_SIZE_MISMATCH: ${existingCount} panes exist; --panes ${req.panes} cannot shrink or close existing panes. Nothing changed.`,
          { changed: false, next: ["hrp tab rebalance --dry-run"] },
        );
      }
      targetTotal = req.panes;
      deltaToCreate = targetTotal - existingCount;
    } else {
      targetTotal = existingCount + ONE_PANE;
      deltaToCreate = ONE_PANE;
    }

    const gridPlan: EqualAreaGridPlan = planEqualAreaGrid(targetTotal, explicitGrid);
    const resolvedHarness =
      action === "split" ? this.resolveSplitHarness(req.harness, self.harness) : { id: "none", argv: [] as string[] };

    const agentByLocalId = this.buildLocalAgentByLocalMap();

    // Pure dry-run: zero terminal spawns, zero document writes.
    if (req.dryRun) {
      const usedIds = collectHerdrDocIds(bound.tab.root);
      const previewAppend: Array<{ paneId: string; terminalId: string }> = [];
      for (let i = 0; i < deltaToCreate; i += 1) {
        const paneId = freshNodeId("p", usedIds);
        previewAppend.push({ paneId, terminalId: `dry-run-${i + ONE_PANE}` });
      }
      const preview = rebalanceHerdrTabRoot(bound.tab.root, {
        appendPanes: previewAppend,
        grid: explicitGrid,
        usedIds,
      });
      const previewLayout = inspectHerdrTabLayout({
        deviceId: this.deviceId,
        spaceId: boundSpaceId,
        spaceName: bound.space.name || boundSpaceId,
        tabId: boundTabId,
        tabName: bound.tab.name || boundTabId,
        revision: beforeRevision,
        root: preview.root,
        selfLocalId: self.localId,
        selfPaneId: bound.selfPaneId,
        selfVisibility: bound.selfVisibility,
        selfStackId: bound.selfStackId,
        agentByLocalId,
      });
      return {
        dryRun: true,
        changed: false,
        layoutCommitted: false,
        spaceId: boundSpaceId,
        tabId: boundTabId,
        beforeRevision,
        afterRevision: beforeRevision,
        requestId: requestId ?? null,
        existingPaneCount: existingCount,
        targetPaneCount: targetTotal,
        panesToCreate: deltaToCreate,
        ...(action === "split" ? { harness: resolvedHarness.id } : {}),
        gridPlan: preview.plan,
        createdPaneIds: [] as string[],
        plannedPaneIds: preview.createdPaneIds,
        unchangedPaneIds: preview.existingPaneIds,
        createdTargets: [] as string[],
        readiness: [] as Array<{ paneId: string; terminalId: string; target: string; harness: string; ready: boolean }>,
        layout: previewLayout,
      };
    }

    this.writable();

    // Fast path: 0 new panes and already matching exact equal-area target grid -> idempotent no-op.
    if (deltaToCreate === 0) {
      const check = rebalanceHerdrTabRoot(bound.tab.root, { grid: explicitGrid });
      if (check.alreadyBalanced) {
        const currentLayout = inspectHerdrTabLayout({
          deviceId: this.deviceId,
          spaceId: boundSpaceId,
          spaceName: bound.space.name || boundSpaceId,
          tabId: boundTabId,
          tabName: bound.tab.name || boundTabId,
          revision: beforeRevision,
          root: bound.tab.root,
          selfLocalId: self.localId,
          selfPaneId: bound.selfPaneId,
          selfVisibility: bound.selfVisibility,
          selfStackId: bound.selfStackId,
          agentByLocalId,
        });
        const receipt = {
          dryRun: false,
          changed: false,
          layoutCommitted: false,
          spaceId: boundSpaceId,
          tabId: boundTabId,
          beforeRevision,
          afterRevision: beforeRevision,
          requestId: requestId ?? null,
          existingPaneCount: existingCount,
          targetPaneCount: targetTotal,
          panesToCreate: 0,
          gridPlan: check.plan,
          createdPaneIds: [] as string[],
          unchangedPaneIds: check.existingPaneIds,
          createdTargets: [] as string[],
          readiness: [] as Array<{ paneId: string; terminalId: string; target: string; harness: string; ready: boolean }>,
          layout: currentLayout,
        };
        if (receiptKey) {
          this.rememberSpatialReceipt(receiptKey, {
            fingerprint,
            stage: "committed",
            createdTerminals: [],
            receipt,
          });
        }
        return receipt;
      }
    }

    // Phase 1: Spawn any missing terminals (reusing created terminals if retrying a partial requestId).
    const createdTerminals: Array<{ terminalId: string; paneId: string; harness: string }> =
      existingReceipt?.stage === "spawning" && existingReceipt.fingerprint === fingerprint
        ? [...existingReceipt.createdTerminals]
        : [];

    if (deltaToCreate > createdTerminals.length) {
      const usedIds = collectHerdrDocIds(bound.tab.root);
      for (const existing of createdTerminals) usedIds.add(existing.paneId);
      const spawnCwd = self.cwd || bound.space.folder || homedir();
      const portalEnv = this.portal.isHookRunning() ? this.portal.childEnv() : undefined;
      const spaceLabel = bound.space.name || boundSpaceId;
      const tabLabel = bound.tab.name || boundTabId;
      const whereLabel = tabLabel ? `${spaceLabel} / ${tabLabel}` : spaceLabel;

      const remaining = deltaToCreate - createdTerminals.length;
      for (let i = 0; i < remaining; i += 1) {
        assertStillBound(caller, this.agents, createdTerminals);
        this.assertPtyCapacity();
        this.creatingPtys += 1;
        let terminalId: string;
        try {
          const generation = this.sessionBindings.begin(this.hrpEnabled, resolvedHarness.argv);
          terminalId = await this.hc.spawnTerminal(resolvedHarness.argv, spawnCwd, portalEnv, { returnToShell: true, generation });
          this.sessionBindings.attach(terminalId, generation);
        } finally {
          this.creatingPtys = Math.max(0, this.creatingPtys - 1);
        }
        const paneId = freshNodeId("p", usedIds);
        createdTerminals.push({ terminalId, paneId, harness: resolvedHarness.id });
        if (receiptKey) {
          this.rememberSpatialReceipt(receiptKey, {
            fingerprint,
            stage: "spawning",
            createdTerminals: [...createdTerminals],
          });
        }
        if (typeof this.hc.label === "function") {
          await this.hc
            .label(terminalId, {
              "herdr.space": boundSpaceId,
              "herdr.tab": boundTabId,
              where: whereLabel,
            })
            .catch(() => {});
        }
      }
    }

    const cleanupUncommittedTerminals = async (dropReceipt: boolean): Promise<string[]> => {
      if (dropReceipt && receiptKey) this.spatialReceipts.delete(receiptKey);
      if (!createdTerminals.length) return [];
      const ids = createdTerminals.map((c) => c.terminalId);
      await Promise.allSettled(ids.map((id) => { this.sessionBindings.attach(id, undefined); return this.hc.kill(id); }));
      return ids;
    };

    // Phase 2: Atomic CAS commit onto the caller's bound Tab ONLY (never desktop active tab).
    let curDoc: HerdrDoc = docEntry.doc;
    let curVersion = beforeRevision;

    for (let attempt = 0; attempt < Host.SPATIAL_CAS_MAX_ATTEMPTS; attempt += 1) {
      const curBound = findBoundTabInHerdrDoc(curDoc, self.localId);
      if (!curBound || curBound.space.id !== boundSpaceId || curBound.tab.id !== boundTabId) {
        const cleaned = await cleanupUncommittedTerminals(true);
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.STALE_LAYOUT,
          "STALE_LAYOUT: caller's bound tab moved or closed during layout commit; refusing to replay onto another tab.",
          { changed: false, next: ["hrp where --json"], details: { tabId: boundTabId, createdTerminals: [], cleanedTerminals: cleaned } },
        );
      }

      const curUnits = extractRebalanceableTabUnits(curBound.tab.root);
      if (action === "split" && req.panes !== undefined && curUnits.length + createdTerminals.length > req.panes) {
        const cleaned = await cleanupUncommittedTerminals(true);
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.STALE_LAYOUT,
          `STALE_LAYOUT: tab already grew to ${curUnits.length} panes concurrently; refusing to shrink or overwrite.`,
          { changed: false, next: ["hrp where --json"], details: { tabId: boundTabId, createdTerminals: [], cleanedTerminals: cleaned } },
        );
      }
      if (explicitGrid && explicitGrid.cols * explicitGrid.rows !== curUnits.length + createdTerminals.length) {
        const cleaned = await cleanupUncommittedTerminals(true);
        throw new SpatialControlError(
          SPATIAL_ERROR_CODES.STALE_LAYOUT,
          `STALE_LAYOUT: pane count changed concurrently to ${curUnits.length}; --grid ${explicitGrid.cols}x${explicitGrid.rows} no longer matches.`,
          { changed: false, next: ["hrp where --json"], details: { tabId: boundTabId, createdTerminals: [], cleanedTerminals: cleaned } },
        );
      }

      const rebuilt = rebalanceHerdrTabRoot(curBound.tab.root, {
        appendPanes: createdTerminals.map((c) => ({ paneId: c.paneId, terminalId: c.terminalId })),
        grid: explicitGrid,
      });

      // Clone ONLY the bound space's bound tab; preserve activeSpaceId, activeTabId, and all other spaces/tabs untouched.
      const nextSpaces = curDoc.spaces.map((sp, si) => {
        if (si !== curBound.spaceIndex) return sp;
        const nextTabs = sp.tabs.map((tb, ti) => {
          if (ti !== curBound.tabIndex) return tb;
          return { ...tb, root: rebuilt.root };
        });
        return { ...sp, tabs: nextTabs };
      });
      const nextDoc: HerdrDoc = { ...curDoc, spaces: nextSpaces };

      assertStillBound(caller, this.agents, createdTerminals);
      const cas = await this.hc.docSetCas("herdr-app", nextDoc, curVersion);
      if (cas.ok) {
        if (typeof this.hc.list === "function") {
          await this.hc.list().catch(() => undefined);
        }
        if (this.hc.terminals.size > 0) {
          this.agents = this.collect();
        }
        this.publishNow();

        const liveByLocal = this.buildLocalAgentByLocalMap();
        const finalLayout: SpatialTabLayout = inspectHerdrTabLayout({
          deviceId: this.deviceId,
          spaceId: boundSpaceId,
          spaceName: curBound.space.name || boundSpaceId,
          tabId: boundTabId,
          tabName: curBound.tab.name || boundTabId,
          revision: cas.version,
          root: rebuilt.root,
          selfLocalId: self.localId,
          selfPaneId: curBound.selfPaneId,
          selfVisibility: curBound.selfVisibility,
          selfStackId: curBound.selfStackId,
          agentByLocalId: liveByLocal,
        });

        const createdTargets = createdTerminals.map((c) => `${this.deviceId}/hc:${c.terminalId}`);
        const readiness = createdTerminals.map((c, idx) => {
          const live = liveByLocal.get(c.terminalId);
          const ready = Boolean(
            live && (c.harness === "shell" || (!live.isShell && !live.exitedToShell && live.status !== "unknown")),
          );
          return {
            paneId: rebuilt.createdPaneIds[idx] ?? c.paneId,
            terminalId: c.terminalId,
            target: `${this.deviceId}/hc:${c.terminalId}`,
            harness: c.harness,
            ready,
            status: live?.status ?? "starting",
          };
        });

        const receipt = {
          dryRun: false,
          changed: true,
          layoutCommitted: true,
          spaceId: boundSpaceId,
          tabId: boundTabId,
          beforeRevision,
          afterRevision: cas.version,
          requestId: requestId ?? null,
          existingPaneCount: curUnits.length,
          targetPaneCount: curUnits.length + createdTerminals.length,
          panesToCreate: createdTerminals.length,
          ...(action === "split" ? { harness: resolvedHarness.id } : {}),
          gridPlan: rebuilt.plan,
          createdPaneIds: rebuilt.createdPaneIds,
          unchangedPaneIds: rebuilt.existingPaneIds,
          createdTargets,
          readiness,
          layout: finalLayout,
        };

        if (receiptKey) {
          this.rememberSpatialReceipt(receiptKey, {
            fingerprint,
            stage: "committed",
            createdTerminals: [...createdTerminals],
            receipt,
          });
        }
        return receipt;
      }

      if (cas.conflict) {
        const freshVal = cas.value as HerdrDoc | null | undefined;
        if (freshVal && typeof freshVal === "object" && Array.isArray(freshVal.spaces)) {
          curDoc = freshVal;
          curVersion = cas.version;
        } else {
          const fresh = await this.readHerdrDocWithVersion();
          if (!fresh) break;
          curDoc = fresh.doc;
          curVersion = fresh.version;
        }
        continue;
      }
      break;
    }

    // When no idempotent `--request-id` exists to reclaim spawned terminals, kill them immediately so no live AI agent PTY leaks.
    const cleaned = receiptKey ? [] : await cleanupUncommittedTerminals(false);
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.STALE_LAYOUT,
      `STALE_LAYOUT: layout revision conflicted after ${Host.SPATIAL_CAS_MAX_ATTEMPTS} attempts; inspect current layout before retrying.`,
      {
        changed: !receiptKey ? false : createdTerminals.length > 0,
        next: ["hrp where --json"],
        details: {
          tabId: boundTabId, beforeRevision, latestRevision: curVersion,
          createdTerminals: receiptKey ? createdTerminals.map((c) => c.terminalId) : [],
          ...(cleaned.length ? { cleanedTerminals: cleaned } : {}),
          gridPlan,
        },
      },
    );
  }

  /** Reject before allocating a sent ticket, and again on receipt from older hosts.
   * Never reinterpret a peer message as a terminal instruction. */
  private checkPeerTell(text: unknown, from: string, to: string): asserts text is string {
    const slash = typeof text === "string" && detectBarePeerSlashCommand(text);
    if (slash) {
      const code = "SLASH_COMMAND_IN_PEER_MESSAGE";
      this.note("warn", "peer.slash_blocked", code, { from, to, ...slash });
      throw new RpcFailure("bad_request",
        `${code}：hrp agents tell 会封装同事消息，无法执行 TUI 斜杠命令。请先用 hrp logs --kind peer.slash_blocked --ai 核对。` +
        `仅在已获明确授权且目标空闲时使用 hrp agents send --raw <target> '${slash.command}'，或用 hrp split 新开窗格。`);
    }
    checkPeerText(text);
  }

  async deliverControl(req: DeliverableControlRequest & { hint?: SelfHint }) {
    const res = await this.deliverables.handleControl(req, async () => { const self = await this.locateSelf(req.hint ?? {}, true, false); return { sessionKey: self.sessionKey || self.key, cwd: self.cwd }; });
    if (res.item) { this.peerProjectionRev += 1; this.sessionReads.invalidateProjections(res.sessionKey); }
    return res;
  }
  /** These entry points are exposed on the private daemon control socket, never the wire RPC map. */
  async peerControl(req: {
    action: string;
    hint: SelfHint;
    target?: string;
    id?: string;
    text?: string;
    interrupt?: boolean;
    queueOnly?: boolean;
    requiresReply?: boolean;
    includeMeta?: boolean;
    panes?: number;
    harness?: string;
    grid?: string;
    dryRun?: boolean;
    requestId?: string;
    pointer?: string;
    maxBytes?: number;
    before?: string;
  }) {
    if (req.action === "read_thread") {
      return this.handleReadThreadControl(req);
    }
    if (req.action === "peers" && !this.hrpEnabled) return { peers: [] };
    const discovering = req.action === "where" || req.action === "peers";
    const writing = !discovering && !(req.dryRun === true && (req.action === "split" || req.action === "rebalance"));
    const self = await this.locateSelf(req.hint, writing, req.action === "reply" || req.action === "status");
    const from = peerRef(self);
    if (discovering) {
      const document = await this.readHerdrDocWithVersion();
      assertStillBound(from, this.agents);
      return discoverTabPeers({
        self, document, agents: this.agents, fallbackPane: this.herdr.find(self.localId)?.pane_id,
        brief: req.action === "peers", enabled: this.hrpEnabled,
      });
    }

    if (req.action === "split" || req.action === "rebalance") {
      return this.handleSpatialTabMutation(req.action, self, req);
    }

    const id = req.id ?? "";
    if (req.action === "status") {
      const reply = this.peerInbox.status(id, from) ?? null;
      if (!req.includeMeta) return { reply };
      const targetKey = this.peerSentTargetById.get(id);
      const targetAgent = targetKey ? this.stateAgents().find((a) => a.key === targetKey) : undefined;
      const threadPointer =
        targetAgent?.sessionKey
          ? encodeThreadPointer({ deviceId: targetAgent.deviceId, agentKey: targetAgent.key, sessionKey: targetAgent.sessionKey })
          : undefined;
      return {
        reply,
        ...(targetKey ? { target: targetKey } : {}),
        ...(threadPointer ? { threadPointer } : {}),
      };
    }
    if (req.action !== "reply" && req.action !== "tell") throw new Error("unknown peer operation");
    this.writable();
    if (self.isShell || self.exitedToShell || self.dormant) throw new Error("not an active agent");
    const reply = req.action === "reply";
    let to;
    let liveTarget: Agent | undefined;
    if (reply) {
      checkPeerText(req.text);
      to = this.peerInbox.lookup(id, from);
    } else {
      const target = resolveExactPeerTarget(req.target, this.stateAgents(), this.devices, this.deviceId);
      if (!target || target.key === self.key || target.isShell || target.exitedToShell || (!target.programPid && !target.sessionKey)) {
        throw new Error("expected an exact live agent target");
      }
      this.checkPeerTell(req.text, self.key, target.key);
      liveTarget = target;
      to = peerRef(target);
    }
    const device = parseAgentKey(to.agent)!.deviceId;
    const message = {
      id: reply ? id : this.peerInbox.start(from, to),
      from: reply ? this.peerWakeRecipients.get(id) ?? from : from,
      to,
      text: req.text,
      reply,
      interrupt: req.interrupt,
      ...(req.requiresReply ? { requiresReply: true } : {}),
      ...(req.queueOnly ? { queueOnly: true } : {}),
    };
    const result = device === this.deviceId ? await this.handlers["agent.peerMessage"](message, this.deviceId) : await this.call(device, "agent.peerMessage", message);
    if (reply) {
      this.peerInbox.forgetInbound(id);
      this.peerWakeRecipients.delete(id);
    } else {
      if (this.peerSentTargetById.size >= Host.PEER_SENT_TARGET_CACHE_MAX) {
        const oldest = this.peerSentTargetById.keys().next().value;
        if (oldest !== undefined) this.peerSentTargetById.delete(oldest);
      }
      this.peerSentTargetById.set(message.id, to.agent);
    }
    const threadPointer =
      !reply && liveTarget?.sessionKey
        ? encodeThreadPointer({ deviceId: liveTarget.deviceId, agentKey: liveTarget.key, sessionKey: liveTarget.sessionKey })
        : undefined;
    return { id: message.id, ...result, ...(threadPointer ? { threadPointer } : {}) };
  }

  private async handleStreamSubscribe(
    f: Extract<ServerFrame, { type: "stream_subscribe" }>,
    reply?: (x: ClientFrame) => void,
    bufferedBytes?: () => number,
    replyBinary?: { send: (bytes: Uint8Array) => void; wireId: string; coalescing?: boolean },
  ): Promise<void> {
    const out = reply ?? ((x: ClientFrame) => this.send(x));
    const allow = this.opts.allow ?? [];
    if (allow.length && !allow.includes(f.from)) {
      out({ type: "stream_open", id: f.id, error: { code: "forbidden", message: "这台电脑没有授权给你" } });
      return;
    }
    const p = (f.params ?? {}) as Record<string, unknown>;
    const agentName = p.agent;
    // EB-13: fence catch-block cleanup strictly by this attempt's owned `meta` token so failed
    // subscribes (e.g. duplicate stream id from another viewer) NEVER clobber an active stream.
    let ownedMeta: HostStreamMeta | null = null;
    let partialStop: (() => void) | null = null;
    try {
      if (f.stream === "portal") {
        if (p.audioOnly === true) this.writable();
        const agentObj = typeof agentName === "string" && agentName ? this.resolve(agentName) : undefined;
        const prev = this.streamMeta.get(f.id);
        if (prev && prev.from !== f.from) throw new RpcFailure("bad_request", "重复的流 id");
        if (prev) this.stopStream(f.id);
        const meta = { from: f.from, kind: "portal" as StreamKind, agent: agentObj?.key ?? "" };
        ownedMeta = meta;
        this.streamMeta.set(f.id, meta);
        if (reply) this.streamReply.set(f.id, reply);
        if (bufferedBytes) this.streamPeerBufferedBytes.set(f.id, bufferedBytes);
        const effectiveReplyBinary = replyBinary ?? (p.binaryFrames === true && p.relayBinary === true && this.relaySupportsBinaryPortal && !reply ? { wireId: f.id, send: (pkt: Uint8Array) => { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pkt, { binary: true, compress: false }); } } : undefined);
        if (p.binaryFrames === true && effectiveReplyBinary) this.streamReplyBinary?.set(f.id, effectiveReplyBinary);
        const rawVideoCodecs = Array.isArray(p.videoCodecs) ? p.videoCodecs.filter((c): c is "h264" | "hevc" => c === "h264" || c === "hevc") : undefined;
        const stop = this.portal.subscribe(
          f.id,
          {
            ...(typeof p.portalId === "string" && p.portalId ? { portalId: p.portalId } : {}),
            ...(agentObj ? { agent: agentObj.key } : {}),
            ...(p.audioOnly === true ? { audio: { nonce: p.audioNonce, authorized: () => this.devices.get(f.from)?.kind === "viewer" && !this.opts.readOnly } } : {}),
            ...(typeof p.fps === "number" ? { fps: p.fps } : {}),
            ...(typeof p.maxWidth === "number" ? { maxWidth: p.maxWidth } : {}),
            ...(typeof p.quality === "number" ? { quality: p.quality } : {}),
            ...(typeof p.showCursor === "boolean" ? { showCursor: p.showCursor } : {}),
            ...(p.binaryFrames === true && effectiveReplyBinary ? { binaryFrames: true } : {}),
            ...(p.binaryFrames === true ? { adaptiveWindow: true } : {}),
            ...(rawVideoCodecs?.length && effectiveReplyBinary ? { videoCodecs: rawVideoCodecs } : {}),
            transport: !reply ? "relay" : p.transport === "local" ? "local" : "p2p",
            getBufferedBytes: bufferedBytes ?? (() => (this.ws?.readyState === WebSocket.OPEN ? this.ws.bufferedAmount : 0)),
          },
          (ev) => { if (this.streamMeta.get(f.id) === meta) this.sendStream(f.id, ev); },
          f.from,
        );
        partialStop = stop;
        this.streamStops.set(f.id, stop);
        this.stopTelemetry?.notifyActivity();
        partialStop = null;
        this.note("info", "stream", `portal stream open from ${this.who(f.from)}`, { direct: Boolean(reply), binary: Boolean(p.binaryFrames === true && effectiveReplyBinary), agent: agentObj?.key });
        out({
          type: "stream_open",
          id: f.id,
          result: { kind: "portal", items: this.portal.listPortals(agentObj?.key) },
        });
        return;
      }
      const a = await this.resolveOrRefreshHc(agentName);
      const prev = this.streamMeta.get(f.id);
      if (prev && prev.from !== f.from) throw new RpcFailure("bad_request", "重复的流 id");
      // The same viewer again (it reconnected through a relay that did not end the old one): the new one replaces it.
      if (prev) this.stopStream(f.id);
      const meta: HostStreamMeta = { from: f.from, kind: f.stream, agent: a.key, programPid: a.programPid };
      ownedMeta = meta;
      this.streamMeta.set(f.id, meta);
      if (reply) this.streamReply.set(f.id, reply);
      if (bufferedBytes) this.streamPeerBufferedBytes.set(f.id, bufferedBytes);
      if (f.stream === "terminal") {
        // Fresh terminal stream subscription resets this caller's resize sequence watermark so remounts start cleanly.
        const resizeCallerKey = resolveTerminalResizeCallerKey(f.from, p);
        const resizeByCaller = this.lastTerminalResizeSeq.get(a.key);
        if (resizeByCaller) {
          resizeByCaller.delete(resizeCallerKey);
          if (resizeByCaller.size === 0) this.lastTerminalResizeSeq.delete(a.key);
        }
        let stop: () => void = () => undefined;
        let openedRaw = false;
        let opened = false;
        const earlyClose: { error: Error | null } = { error: null };
        // `screen: false`: only queue notices (they go to every terminal stream of the agent).
        if (p.screen !== false) {
          const onHcError = (error: Error) => {
            if (this.streamMeta.get(f.id) !== meta) return;
            if (!opened) {
              earlyClose.error = error;
              return;
            }
            this.closeStreamWithError(f.id, { code: "not_found", message: error.message || "终端流已关闭" });
          };
          const onPollError = (error: Error) => {
            if (this.streamMeta.get(f.id) === meta) this.sendStream(f.id, { kind: "stale", message: error.message, at: Date.now() });
          };
          const hcBacked = a.source === "hc" || (a.source === "herdr" && this.hc.terminals.has(a.localId));
          if (p.raw === true && hcBacked) {
            openedRaw = true;
            let seq = 0;
            const cols = typeof p.cols === "number" && Number.isFinite(p.cols) ? p.cols : 80;
            const rows = typeof p.rows === "number" && Number.isFinite(p.rows) ? p.rows : 24;
            const rawHistory = p.history === undefined ? 2000 : Number(p.history);
            const history = Math.min(Math.max(Number.isFinite(rawHistory) ? Math.floor(rawHistory) : 2000, 0), 4000);
            const display = p.display && typeof p.display === "object" ? (p.display as TerminalDisplay) : undefined;
            let lastOscOnlyEmitAt = 0;
            let lastEmitCols = cols;
            let lastEmitRows = rows;
            let pendingOsc: { chunk: Buffer; cols: number; rows: number } | null = null;
            let pendingOscTimer: NodeJS.Timeout | null = null;
            let rawStopped = false;
            const clearPendingOsc = () => {
              pendingOsc = null;
              if (pendingOscTimer !== null) {
                clearTimeout(pendingOscTimer);
                pendingOscTimer = null;
              }
            };
            const emitRawChunk = (outChunk: Buffer, outCols: number, outRows: number, atMs: number) => {
              lastEmitCols = outCols;
              lastEmitRows = outRows;
              const ev: TerminalDataEvent = {
                kind: "terminal_data",
                seq: ++seq,
                data: outChunk.toString("base64"),
                cols: outCols,
                rows: outRows,
                at: atMs,
              };
              this.sendStream(f.id, ev);
            };
            const flushPendingOsc = (atMs = Date.now()) => {
              const next = pendingOsc;
              clearPendingOsc();
              if (!next || rawStopped || this.streamMeta.get(f.id) !== meta) return;
              lastOscOnlyEmitAt = atMs;
              emitRawChunk(next.chunk, next.cols, next.rows, atMs);
            };
            try {
              const stopRawWatch = await this.hc.watchRaw(
                a.localId,
                { cols, rows, history, display },
                (chunk, curCols, curRows) => {
                  if (rawStopped || this.streamMeta.get(f.id) !== meta) return;
                  const nowMs = Date.now();
                  if (isPureOscTitleChunk(chunk)) {
                    const elapsedMs = nowMs - lastOscOnlyEmitAt;
                    if (
                      curCols === lastEmitCols &&
                      curRows === lastEmitRows &&
                      elapsedMs >= 0 &&
                      elapsedMs < OSC_ONLY_TITLE_MIN_INTERVAL_MS
                    ) {
                      pendingOsc = { chunk: Buffer.from(chunk), cols: curCols, rows: curRows };
                      if (pendingOscTimer === null) {
                        const delayMs = Math.max(1, OSC_ONLY_TITLE_MIN_INTERVAL_MS - elapsedMs);
                        pendingOscTimer = setTimeout(() => {
                          pendingOscTimer = null;
                          flushPendingOsc();
                        }, delayMs);
                        pendingOscTimer.unref?.();
                      }
                      return;
                    }
                    // Interval elapsed or dimensions changed: this newer OSC supersedes any buffered title.
                    clearPendingOsc();
                    lastOscOnlyEmitAt = nowMs;
                    emitRawChunk(chunk, curCols, curRows, nowMs);
                    return;
                  }
                  if (pendingOsc !== null || pendingOscTimer !== null) {
                    flushPendingOsc(nowMs);
                  }
                  emitRawChunk(chunk, curCols, curRows, nowMs);
                },
                onHcError,
              );
              stop = () => {
                rawStopped = true;
                clearPendingOsc();
                stopRawWatch();
              };
            } catch (err) {
              rawStopped = true;
              clearPendingOsc();
              throw err;
            }
          } else {
            const render = this.terminalPainter(f.id, p.rows === true);
            let lastFooter = "";
            const paint = (screen: ScreenLines) => {
              if (this.streamMeta.get(f.id) !== meta) return;
              render(screen);
              const footer = screen.lines.slice(-MODEL_FOOTER_LINES).join("\n");
              if (footer === lastFooter) return;
              lastFooter = footer;
              const liveA = this.selfByKey.get(a.key) ?? a;
              if (!endsInPanel(footer) && this.observedModels.observe(liveA, parseTerminalModelAndThinking(liveA.harness, footer))) this.publish();
            };
            if (a.source === "hc") {
              const history = Math.min(Math.max(Number(p.history ?? 120) || 120, 0), 600);
              stop = await this.hc.watch(a.localId, history, paint, onHcError, { text: p.rows !== true });
            } else {
              let busy = false;
              const tick = async () => {
                if (busy) return;
                busy = true;
                try {
                  const r = a.source === "herdr" ? await this.herdr.read(a.localId, 400) : null;
                  if (r) paint({ lines: (r.ansi ?? r.text).split("\n"), text: r.text, cols: 0, rows: 0 });
                } catch (e) {
                  onPollError(e as Error);
                } finally {
                  busy = false;
                }
              };
              const timer = setInterval(() => void tick(), 500);
              void tick();
              stop = () => clearInterval(timer);
            }
          }
          partialStop = stop;
        }
        // Unsubscribed (or replaced) while the watch was starting.
        if (this.streamMeta.get(f.id) !== meta) {
          stop();
          partialStop = null;
          return;
        }
        if (earlyClose.error) {
          stop();
          partialStop = null;
          throw new RpcFailure("not_found", earlyClose.error.message || "终端流已关闭");
        }
        this.streamStops.set(f.id, stop);
        this.stopTelemetry?.notifyActivity();
        partialStop = null;
        opened = true;
        this.note("info", "stream", `terminal stream open ${a.key} from ${this.who(f.from)}`, { direct: Boolean(reply), raw: openedRaw });
        out({ type: "stream_open", id: f.id, result: { kind: "terminal", agent: a.key, ...(openedRaw ? { raw: true } : {}) } });
        return;
      }
      const target = await this.sessionTarget(a.key, p.sub);
      if (!target) throw new RpcFailure("not_found", "这个 agent 没有对话会话");
      const sessionKey = target.key;
      if (this.streamMeta.get(f.id) !== meta) return; // unsubscribed while the session was looked up
      requireSessionOwner(target, this.resolve(a.key));
      meta.agentSessionKey = target.agent.sessionKey;
      if (p.sub) meta.childSession = sessionKey;
      let generation = 0;
      meta.sessionKey = sessionKey;
      let activeSessionKey: string | null = sessionKey;
      let stopped = false;
      const lostParent = () => {
        if (!target.lineage || target.lineage()) return false;
        this.closeStreamWithError(f.id, { code: "conflict", message: "子会话归属已更改，请重新选择" });
        return true;
      };
      const seen = new Map<string, string>();
      /** Event id -> `clock` when the live stream last sent it, so an older page read cannot undo it. */
      const liveAt = new Map<string, number>();
      let lastPageSnap: SessionPageSnapshot | null = null;
      let clock = 0;
      const projectMany = (event: ConvEvent) =>
        this.peerTimeline.projectMany(
          event,
          p.sub ? undefined : peerRef(this.selfByKey.get(a.key) ?? a),
          (k, id) => this.resolvePeerSender(k, id),
        );
      const seenFinal = new Set<string>();
      const forward = (e: ConvEvent, fromLive: boolean) => {
        if (!fromLive && e.partial && seenFinal.has(e.id)) return;
        const isCmdOut = e.kind === "system" && (e.subtype === "command_output" || e.subtype === "command_error");
        const hasCmdLabel = isCmdOut && typeof e.summary === "string" && e.summary.startsWith("/");
        if (!fromLive && isCmdOut && !hasCmdLabel && seen.get(e.id)?.startsWith("cmd:")) return;
        const rawSig = sessionEventSignature(e);
        const sig = hasCmdLabel ? `cmd:${rawSig}` : rawSig;
        if (fromLive) liveAt.set(e.id, ++clock);
        if (seen.get(e.id) === sig) return;
        seen.set(e.id, sig);
        if (!e.partial) seenFinal.add(e.id);
        if (seen.size > 2000) {
          const old = seen.keys().next().value!;
          seen.delete(old); seenFinal.delete(old); liveAt.delete(old);
        }
        const at = Date.now();
        for (const pe of projectMany(e)) {
          this.sendStream(f.id, { kind: "session", event: pe, at });
        }
        if (fromLive && e.kind === "tool_call") {
          this.portal.inspectToolCallForPortal(a, e.name, e.input);
        }
      };
      let busy = false;
      let again = false;
      let failing = false;
      let initialLoaded = false;
      let lastLivePushAt = 0;
      let pendingReplaceReason: "rotate" | null = null;
      let pendingCatchup = parseSessionStreamCatchupParams(p);
      let pendingLiveOverflow = false;
      const pendingRotateLive: ConvEvent[] = [];
      const isStreamAgentWorking = () => {
        const cur = this.agents.find((x) => x.key === a.key) ?? this.selfByKey.get(a.key);
        return cur?.status === "working";
      };
      const tick = async (opts?: { bypassCache?: boolean }) => {
        if (stopped || !activeSessionKey || lostParent()) return;
        if (busy) {
          again = true;
          return;
        }
        const curKey = activeSessionKey;
        const epoch = generation;
        const bound = this.agents.find(x => x.key === a.key);
        const owner = bound && sessionOwner(bound);
        const stale = () => stopped || activeSessionKey !== curKey || epoch !== generation || lostParent();
        busy = true;
        const at = clock;
        try {
          const catchup = pendingReplaceReason ? null : pendingCatchup;
          const fetchOpts = catchup || pendingReplaceReason ? { ...opts, bypassCache: true } : opts;
          const r = await this.readSessionPage(curKey, pendingReplaceReason ? 200 : catchup ? 80 : 40, undefined, fetchOpts);
          if (stale()) return;
          if (catchup) {
            const overflowed = pendingLiveOverflow;
            const decision = overflowed ? ({ mode: "replace" } as const) : computeStreamCatchupDelivery(r.events, catchup, r.more);
            if (decision.mode === "replace") {
              pendingCatchup = null; pendingReplaceReason = "rotate";
              if (overflowed) { pendingLiveOverflow = false; pendingRotateLive.length = 0; }
              const snap = overflowed || (r.more && r.events.length < 200) ? await this.readSessionPage(curKey, 200, undefined, { bypassCache: true }) : r;
              if (stale()) return;
              if (failing) { failing = false; this.sendStream(f.id, { kind: "alive", at: Date.now() }); }
              pendingReplaceReason = null;
              const liveBuf = pendingRotateLive.splice(0, pendingRotateLive.length);
              const merged = snap.events.slice();
              const byId = new Map(merged.map((ev, i) => [ev.id, i] as const));
              for (const ev of liveBuf) {
                if (ev.session !== curKey) continue;
                const ei = byId.get(ev.id);
                if (ei === undefined) { byId.set(ev.id, merged.length); merged.push(ev); }
                else if (shouldReplaceRotateEvent(merged[ei]!, ev)) merged[ei] = ev;
              }
              seen.clear(); seenFinal.clear(); liveAt.clear();
              for (const e of merged) { seen.set(e.id, sessionEventSignature(e)); if (!e.partial) seenFinal.add(e.id); }
              lastPageSnap = buildSessionPageSnapshot(merged, snap.more);
              initialLoaded = true;
              this.sendStream(f.id, { kind: "session_replace", sessionKey: curKey, events: merged.flatMap(projectMany), more: snap.more, nextBefore: snap.nextBefore, reason: "rotate", boundaryTs: Date.now(), at: Date.now() });
              return;
            }
            if (failing) { failing = false; this.sendStream(f.id, { kind: "alive", at: Date.now() }); }
            pendingCatchup = null;
            if (decision.mode === "delta") {
              const deltaIds = new Set(decision.events.map((e) => e.id));
              const pageById = new Map(r.events.map((e) => [e.id, e] as const));
              for (const e of r.events) { if (!deltaIds.has(e.id)) { seen.set(e.id, sessionEventSignature(e)); if (!e.partial) seenFinal.add(e.id); } }
              for (const e of decision.events) { if ((liveAt.get(e.id) ?? 0) <= at) forward(e, false); }
              for (const e of pendingRotateLive.splice(0, pendingRotateLive.length)) {
                if (e.session !== curKey) continue;
                const existing = pageById.get(e.id);
                if (existing && !shouldReplaceRotateEvent(existing, e)) continue;
                forward(e, true);
              }
              if (clock === at && (r.events.length > 0 || !r.more)) lastPageSnap = buildSessionPageSnapshot(r.events, r.more);
              initialLoaded = true;
              return;
            }
          }
          if (failing) { failing = false; this.sendStream(f.id, { kind: "alive", at: Date.now() }); }

          if (pendingReplaceReason) {
            const reason = pendingReplaceReason;
            pendingReplaceReason = null;
            const liveDuringRotate = pendingRotateLive.splice(0, pendingRotateLive.length);
            const mergedEvents = r.events.slice();
            if (liveDuringRotate.length > 0) {
              const indexById = new Map<string, number>();
              for (let i = 0; i < mergedEvents.length; i += 1) {
                indexById.set(mergedEvents[i]!.id, i);
              }
              for (const ev of liveDuringRotate) {
                if (ev.session !== curKey) continue;
                const existingIdx = indexById.get(ev.id);
                if (existingIdx === undefined) {
                  indexById.set(ev.id, mergedEvents.length);
                  mergedEvents.push(ev);
                } else if (shouldReplaceRotateEvent(mergedEvents[existingIdx]!, ev)) {
                  mergedEvents[existingIdx] = ev;
                }
              }
            }
            seen.clear(); seenFinal.clear(); liveAt.clear(); pendingLiveOverflow = false;
            for (const e of mergedEvents) { seen.set(e.id, sessionEventSignature(e)); if (!e.partial) seenFinal.add(e.id); }
            lastPageSnap = buildSessionPageSnapshot(mergedEvents, r.more);
            initialLoaded = true;
            this.sendStream(f.id, {
              kind: "session_replace",
              sessionKey: curKey,
              events: mergedEvents.flatMap(projectMany),
              more: r.more,
              nextBefore: r.nextBefore,
              reason,
              boundaryTs: Date.now(),
              at: Date.now(),
            });
            return;
          }

          // RC-5: detect genuine in-place transcript truncation/rewind via `r.more` + monotonic `pos`
          // (NEVER `r.events.length < 40`, because `cleanEvent` strips ~25% `usage` events from raw 40-event pages!).
          if (initialLoaded && lastPageSnap && lastPageSnap.ids.length > 0) {
            const rewindVerdict = detectSessionPageRewind(lastPageSnap, { events: r.events, more: r.more });
            if (rewindVerdict === "empty_filtered") {
              // All 40 raw tail events were stripped (`usage`/system noise) while `r.more === true`:
              // keep prior snapshot intact and never falsely clear/wipe ChatUI.
              return;
            }
            if (rewindVerdict === "clear" || rewindVerdict === "rewind") {
              // On a genuine long-session rewind (`r.more === true`), fetch a full 200-event page
              // so Desktop/Mobile receive enough history to fill the viewport + valid `nextBefore`.
              // An HTTP snapshot started before the last live write may not
              // erase it. Recheck against the new head, including after expansion.
              if (clock !== at) { again = true; return; }
              let replacePage = r;
              if (rewindVerdict === "rewind" && r.more) {
                replacePage = await this.readSessionPage(curKey, 200);
                if (stale()) return;
                if (clock !== at) { again = true; return; }
              }
              seen.clear(); seenFinal.clear(); liveAt.clear();
              for (const e of replacePage.events) { seen.set(e.id, sessionEventSignature(e)); if (!e.partial) seenFinal.add(e.id); }
              lastPageSnap = buildSessionPageSnapshot(replacePage.events, replacePage.more);
              this.sendStream(f.id, {
                kind: "session_replace",
                sessionKey: curKey,
                events: replacePage.events.flatMap(projectMany),
                more: replacePage.more,
                nextBefore: replacePage.nextBefore,
                reason: rewindVerdict === "clear" ? "clear" : "rewind",
                boundaryTs: Date.now(),
                at: Date.now(),
              });
              return;
            }
          }

          let todoUpdated = false;
          const liveAgent = this.agents.find((x) => x.key === a.key) ?? this.selfByKey.get(a.key) ?? a;
          const liveAgentForTodo = !p.sub
            ? liveAgent.sessionKey === curKey
              ? liveAgent
              : { ...liveAgent, sessionKey: curKey }
            : undefined;
          const todoProj = liveAgentForTodo ? this.todoFor(liveAgentForTodo) : undefined;
          for (const e of r.events) {
            if ((liveAt.get(e.id) ?? 0) <= at) {
              if (clock === at && todoProj?.observe(e)) todoUpdated = true;
              const isFresh = initialLoaded && !seen.has(e.id);
              forward(e, false);
              if (isFresh && e.kind === "tool_call") {
                this.portal.inspectToolCallForPortal(a, e.name, e.input);
              }
            }
          }
          if (todoUpdated) this.publish();
          if (clock === at && (r.events.length > 0 || !r.more)) {
            lastPageSnap = buildSessionPageSnapshot(r.events, r.more);
          }
          initialLoaded = true;
        } catch (e) {
          if (stale()) return;
          if (isTerminalNotFoundUnifloError(e)) {
            if (!meta.childSession && bound && owner) this.dropMissingSession({ agent: bound, owner, key: curKey });
            if (!stopped) this.closeStreamWithError(f.id, { code: "not_found", message: "对话已不存在，请重新订阅" });
            return;
          }
          if (!failing) this.sendStream(f.id, { kind: "stale", message: (e as Error).message, at: Date.now() });
          failing = true;
          if (pendingCatchup && pendingRotateLive.length > 0) {
            for (const ev of pendingRotateLive.splice(0, pendingRotateLive.length)) { if (ev.session === curKey) forward(ev, true); }
          }
        } finally {
          busy = false;
          if (again && !stopped) {
            again = false;
            void tick();
          }
        }
      };
      // Uniflo pushes each event as it indexes it; the page is read when it can't (too long to send as is,
      // the push link just came back) and, slowly, to recover. Without the push, the page is read 4 times a second.
      let offLive: (() => void) | null = null;
      const attachLive = (key: string) => {
        offLive?.();
        const epoch = generation;
        offLive = this.uniflo.onEvents(key, (e) => {
          if (stopped || activeSessionKey !== key || epoch !== generation || lostParent()) return;
          if (e && !this.uniflo.belongsToSession(key, e.session)) return;
          if (e) {
            lastLivePushAt = Date.now();
            if (pendingReplaceReason || (pendingCatchup && !failing)) {
              const existingIdx = pendingRotateLive.findIndex((item) => item.id === e.id && item.session === e.session);
              if (existingIdx >= 0) {
                if (shouldReplaceRotateEvent(pendingRotateLive[existingIdx]!, e)) pendingRotateLive[existingIdx] = e;
              } else {
                if (pendingRotateLive.length >= MAX_PENDING_ROTATE_LIVE_EVENTS) { pendingRotateLive.shift(); pendingLiveOverflow = true; again = true; }
                pendingRotateLive.push(e);
              }
              if (pendingCatchup && !failing) return;
            }
            forward(e, true);
          } else {
            void tick();
          }
        });
      };
      attachLive(sessionKey);
      meta.clearSession = () => {
        generation++;
        activeSessionKey = null;
        offLive?.();
        offLive = null;
        seen.clear(); seenFinal.clear(); liveAt.clear(); pendingLiveOverflow = false;
        pendingRotateLive.length = 0;
        lastPageSnap = null;
        initialLoaded = false;
        pendingReplaceReason = null;
        pendingCatchup = null;
      };
      meta.rebindSession = (nextKey: string) => {
        if (stopped || !nextKey || meta.childSession) return;
        generation++;
        activeSessionKey = nextKey;
        meta.sessionKey = nextKey;
        meta.agentSessionKey = nextKey;
        seen.clear(); seenFinal.clear(); liveAt.clear(); pendingLiveOverflow = false;
        pendingRotateLive.length = 0;
        lastPageSnap = null;
        initialLoaded = false;
        pendingCatchup = null;
        pendingReplaceReason = "rotate";
        attachLive(nextKey);
        void tick();
      };
      let timer: NodeJS.Timeout | undefined;
      const WORKING_SSE_SILENCE_BYPASS_MS = 2_000;
      const DEFAULT_LIVE_POLL_CEILING_MS = 20_000;
      const nextPollDelayMs = () => {
        if (!this.uniflo.live) return this.sessionPollMs;
        if (isStreamAgentWorking() && this.sessionPollLiveMs <= DEFAULT_LIVE_POLL_CEILING_MS) {
          return Math.min(this.sessionPollLiveMs, this.sessionPollWorkingLiveMs);
        }
        return this.sessionPollLiveMs;
      };
      const poll = () => {
        timer = setTimeout(() => {
          const bypassCache =
            this.uniflo.live &&
            isStreamAgentWorking() &&
            Date.now() - lastLivePushAt >= WORKING_SSE_SILENCE_BYPASS_MS;
          void tick(bypassCache ? { bypassCache: true } : undefined).finally(() => {
            if (!stopped) poll();
          });
        }, nextPollDelayMs());
        timer.unref?.();
      };
      void tick();
      poll();
      this.streamStops.set(f.id, () => {
        stopped = true;
        clearTimeout(timer);
        offLive?.();
        offLive = null;
      });
      this.stopTelemetry?.notifyActivity();
      this.note("info", "stream", `session stream open ${a.key} from ${this.who(f.from)}`, { direct: Boolean(reply), sub: typeof p.sub === "string" ? p.sub : undefined });
      out({ type: "stream_open", id: f.id, result: { kind: "session", sessionKey } });
    } catch (e) {
      const error: RpcError = e instanceof RpcFailure ? { code: e.code, message: e.message } : { code: "internal", message: String(e) };
      if (partialStop) {
        try {
          partialStop();
        } catch {
          /* ignore */
        }
        partialStop = null;
      }
      if (ownedMeta && this.streamMeta.get(f.id) === ownedMeta) {
        const stopFn = this.streamStops.get(f.id);
        if (stopFn) {
          this.streamStops.delete(f.id);
          this.stopTelemetry?.notifyActivity();
          try {
            stopFn();
          } catch {
            /* ignore */
          }
        }
        this.streamMeta.delete(f.id);
        this.streamReply.delete(f.id);
        this.streamReplyBinary?.delete(f.id);
        this.streamPeerBufferedBytes.delete(f.id);
        this.streamSentPortalFrame.delete(f.id);
      }
      out({ type: "stream_open", id: f.id, error });
      if (error.code !== "not_found") this.note("warn", "stream", `${f.stream} stream for ${String(agentName)} failed: ${error.code}: ${error.message}`);
    }
  }

  /**
   * Sends a terminal's paints on stream `id`, unchanged ones skipped. `rows`:
   * as `terminal_rows` changes (only what moved or changed); else a whole
   * `terminal` screen each time, for apps before that.
   */
  private terminalPainter(id: string, rows: boolean): (paint: ScreenLines) => void {
    let last: string[] | null = null;
    let lastText: string | undefined;
    let seq = 0;
    return ({ lines, text, cols, rows: height, cursor }) => {
      if (!rows) {
        const same = last && text === lastText && last.length === lines.length && lines.every((l, i) => l === last![i]);
        if (same) return;
        last = lines;
        lastText = text;
        const screen = { ansi: lines.join("\n"), text: text ?? "", ...(cols ? { cols, rows: height } : {}), ...(cursor ? { cursor } : {}) };
        this.sendStream(id, { kind: "terminal", screen, at: Date.now() });
        return;
      }
      const change = rowsChange(last, lines);
      if (!change) return;
      last = lines;
      const event: TerminalRowsEvent = { kind: "terminal_rows", seq: ++seq, cols, rows: height, ...(cursor ? { cursor } : {}), ...change, at: Date.now() };
      this.sendStream(id, event);
    };
  }

  private stopStream(id: string): void {
    const meta = this.streamMeta.get(id);
    this.streamStops.get(id)?.();
    this.streamStops.delete(id);
    this.stopTelemetry?.notifyActivity();
    this.streamMeta.delete(id);
    this.streamReply.delete(id);
    this.streamReplyBinary?.delete(id);
    this.streamPeerBufferedBytes?.delete(id);
    this.streamSentPortalFrame.delete(id);
    this.sessionDropGrace?.clear(id);
    if (meta) {
      this.note("info", "stream", `${meta.kind} stream closed ${meta.agent || "(global)"} (${this.who(meta.from)})`);
    }
  }

  private closeStreamWithError(id: string, error: RpcError): void {
    const reply = this.streamReply.get(id);
    this.stopStream(id);
    const frame: ClientFrame = { type: "stream_open", id, error };
    if (reply) reply(frame);
    else this.send(frame);
  }

  private closeStreamsForAgent(agentKey: string, message: string): void {
    for (const [id, meta] of [...this.streamMeta.entries()]) {
      if (meta.kind === "portal" || meta.agent !== agentKey) continue;
      this.closeStreamWithError(id, { code: "not_found", message });
    }
  }

  private scheduleResetRefresh(pid?: number): void {
    if (this.stopped) return;
    for (const delay of [450, 1500]) {
      const t = setTimeout(() => {
        this.resetRefreshTimers.delete(t);
        if (this.stopped) return;
        if (pid) this.sessionHints.invalidatePid(pid);
        this.uniflo.clearNamedNegativeCache();
        this.uniflo.triggerRefreshSoon(true);
        this.publish();
      }, delay);
      t.unref?.();
      this.resetRefreshTimers.add(t);
    }
  }

  private handleSessionReset(a: Agent, command: string, boundaryTs: number): void {
    const rawTerm = a.source === "hc" ? this.hc.terminals.get(a.localId) : undefined;
    const pid = rawTerm?.foreground?.pid ?? a.programPid;
    const argv = rawTerm?.foreground?.argv;
    const current = this.agents.find(x => x.key === a.key);
    if (!current || sessionOwner(current) !== sessionOwner(a) || (a.programPid && a.programPid !== pid)) return;
    const prevSessionKey = a.sessionKey ?? this.sessionClearedByAgent.get(a.key)?.prevSessionKey;
    this.sessionClearedByAgent.set(a.key, { at: boundaryTs, prevSessionKey, command, pid });
    // publish() is debounced. Fence incoming reads and old promises synchronously.
    const cleared = { ...current, sessionKey: undefined, sessionClearedAt: boundaryTs };
    this.agents = this.agents.map(x => x === current ? cleared : x);
    this.selfByKey.set(a.key, cleared);
    this.sessionHints.markSessionReset(a.key, pid, argv, harnessId(a.harness));
    if (pid) this.sessionHints.invalidatePid(pid);
    if (prevSessionKey) this.uniflo.resetSessionEvents(prevSessionKey);
    this.uniflo.clearNamedNegativeCache();
    this.uniflo.triggerRefreshSoon(true);
    this.falseWorkingByAgent.delete(a.key); this.staleBlockedResumedByAgent.delete(a.key);
    this.foregroundTurnActiveByAgent.delete(a.key);
    this.bumpForegroundGen(a.key);
    this.liveQuestionToolByAgent.delete(a.key);
    this.subscreenByAgent.delete(a.key);

    // Emit structured `session_cleared` on active session streams for this agent (NEVER kill with not_found crash!).
    for (const [id, meta] of [...this.streamMeta.entries()]) {
      if (meta.kind !== "session" || meta.agent !== a.key) continue;
      if (meta.childSession) {
        this.closeStreamWithError(id, { code: "conflict", message: "父会话已重置，请重新选择子会话" });
        continue;
      }
      const prevKey = meta.sessionKey ?? meta.agentSessionKey ?? a.sessionKey;
      meta.lastClearedAt = boundaryTs;
      meta.agentSessionKey = undefined;
      meta.sessionKey = undefined;
      meta.clearSession?.();
      this.sendStream(id, {
        kind: "session_cleared",
        ...(prevKey ? { prevSessionKey: prevKey } : {}),
        nextSessionKey: null,
        command,
        boundaryTs,
        at: Date.now(),
      });
    }
    this.publish();
    this.scheduleResetRefresh(pid);
  }

  private reconcileStreams(prevAgents: Agent[], nextAgents: Agent[]): void {
    if (!this.streamMeta.size) return;
    const prevByKey = new Map(prevAgents.map((a) => [a.key, a] as const));
    const nextByKey = new Map(nextAgents.map((a) => [a.key, a] as const));
    for (const [id, meta] of [...this.streamMeta.entries()]) {
      if (meta.kind === "portal" || !meta.agent) continue;
      const next = nextByKey.get(meta.agent);
      const prev = prevByKey.get(meta.agent);
      if (!next) {
        this.closeStreamWithError(id, {
          code: "not_found",
          message: meta.kind === "session" ? "这个 agent 已退出，对话流已关闭" : "这个终端已关闭",
        });
        continue;
      }
      if (meta.kind === "session") {
        const exited = next.isShell || isExitedToShell(next);
        const boundSession = meta.agentSessionKey ?? prev?.sessionKey;
        const boundPid = meta.programPid ?? prev?.programPid;
        const sessionDropped = !next.sessionKey;
        const sessionRotated = Boolean(boundSession && next.sessionKey && next.sessionKey !== boundSession);
        const handed = !sessionRotated && !sessionDropped && hasVerifiedModelHandoff({
          programPid: boundPid, sessionKey: boundSession, sessionClearedAt: prev?.sessionClearedAt,
        }, next);
        if (handed) meta.programPid = next.programPid;
        const pidChanged = !handed && Boolean(typeof boundPid === "number" && boundPid > 0 && next.programPid !== boundPid);
        if (exited || pidChanged) {
          this.closeStreamWithError(id, {
            code: "not_found",
            message: pidChanged ? "会话已切换，请重新订阅" : "这个 agent 已退出会话",
          });
          continue;
        }
        if (!meta.sessionKey && !meta.clearSession && !this.streamStops.has(id)) continue; // lookup still pending
        if (meta.childSession) {
          if (sessionDropped || sessionRotated || (next.sessionClearedAt && next.sessionClearedAt !== prev?.sessionClearedAt))
            this.closeStreamWithError(id, { code: "conflict", message: "父会话已切换，请重新选择子会话" });
          continue;
        }
        const clearedAt = next.sessionClearedAt;
        // Clean `/clear` or `/new` drop: keep stream open and emit `session_cleared` instead of crash `not_found`.
        if (sessionDropped) {
          if (clearedAt) {
            this.sessionDropGrace.clear(id);
            if (meta.lastClearedAt !== clearedAt) {
              meta.lastClearedAt = clearedAt;
              meta.agentSessionKey = undefined;
              meta.sessionKey = undefined;
              meta.clearSession?.();
              const clearInfo = this.sessionClearedByAgent.get(next.key);
              this.sendStream(id, { kind: "session_cleared", ...(boundSession ? { prevSessionKey: boundSession } : {}), nextSessionKey: null, ...(clearInfo?.command ? { command: clearInfo.command } : {}), boundaryTs: clearedAt, at: Date.now() });
            }
            continue;
          }
          const grace = this.sessionDropGrace.check(id, Date.now());
          if (grace.action === "grace") {
            if (grace.first) { meta.sessionKey = undefined; meta.clearSession?.(); this.sendStream(id, { kind: "stale", message: "会话索引同步中，正在自动重连", at: Date.now() }); }
            continue;
          }
          this.closeStreamWithError(id, { code: "not_found", message: "这个 agent 已退出会话" });
          continue;
        }
        // Clean session rotation on the same live process (or post-clear / grace recovery): rebind in place!
        const recoveredFromGrace = this.sessionDropGrace.clear(id);
        if (next.sessionKey && (sessionRotated || (!meta.sessionKey && meta.lastClearedAt !== undefined) || recoveredFromGrace)) {
          const prevKey = boundSession ?? this.sessionClearedByAgent.get(next.key)?.prevSessionKey;
          const boundaryTs = clearedAt ?? Date.now();
          const emitCleared = clearedAt !== undefined || meta.lastClearedAt !== undefined;
          meta.agentSessionKey = next.sessionKey; meta.sessionKey = next.sessionKey;
          if (recoveredFromGrace) this.sendStream(id, { kind: "alive", at: Date.now() });
          if (emitCleared) {
            const clearInfo = this.sessionClearedByAgent.get(next.key);
            this.sendStream(id, { kind: "session_cleared", ...(prevKey ? { prevSessionKey: prevKey } : {}), nextSessionKey: next.sessionKey, ...(clearInfo?.command ? { command: clearInfo.command } : {}), boundaryTs, at: Date.now() });
          }
          meta.rebindSession?.(next.sessionKey);
        }
      }
    }
  }

  private queueEvent(agent: string, event: unknown): void {
    const payload = event as Record<string, unknown>;
    const cur = this.selfByKey.get(agent) ?? this.agents.find((x) => x.key === agent);
    const enriched = { kind: "queue", deviceId: this.deviceId, agentKey: agent, ...(cur?.sessionKey ? { sessionKey: cur.sessionKey } : {}), ...payload, at: Date.now() };
    for (const [id, meta] of this.streamMeta) {
      if (meta.kind === "terminal" && meta.agent === agent) this.sendStream(id, enriched);
    }
  }

  /** Serializes a custom terminal operation (e.g. slash execution) through per-agent `sendQueues` so keystrokes never interleave. */
  private enqueueSerializedTask<T>(a: Agent, text: string, task: () => Promise<T>): Promise<T> {
    const id = buildHostScopedQueueId(this.deviceId, ++this.queueSeq, Date.now(), globalThis.crypto?.randomUUID?.().slice(0, 6));
    return new Promise<T>((resolve, reject) => {
      const q = this.sendQueues.get(a.key) ?? [];
      q.push({
        id,
        text,
        enter: true,
        delivery: "auto",
        run: async () => {
          try {
            resolve(await task());
          } catch (err) {
            reject(err);
          }
        },
      });
      this.sendQueues.set(a.key, q);
      if (q.length === 1) void this.drainSendQueue(a);
    });
  }

  /**
   * Sends a verified active-steer key chord (e.g. Antigravity `alt+m`) after a message has been
   * pasted into a busy `hc` terminal, then inspects the live terminal viewport when available to
   * confirm the terminal queue (`extractTerminalQueuedMessages`) actually drained (retrying cleanly
   * up to `PEER_STEER_VERIFY_MAX_RETRIES` while re-verifying the target stayed working and unblocked).
   */
  private async steerHcTerminalActive(
    checkTarget: () => Agent,
    steerKey: "alt+m",
  ): Promise<{ steered: boolean; steerMode: PeerSteerMode }> {
    const rawSettle = this.opts.peerSteerSettleMs;
    const settleMs =
      typeof rawSettle === "number" && Number.isFinite(rawSettle)
        ? Math.max(0, rawSettle)
        : PEER_STEER_POST_SEND_SETTLE_MS;
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }

    const rawVerifyInterval = this.opts.peerSteerVerifyIntervalMs;
    const verifyIntervalMs =
      typeof rawVerifyInterval === "number" && Number.isFinite(rawVerifyInterval)
        ? Math.max(0, rawVerifyInterval)
        : PEER_STEER_VERIFY_INTERVAL_MS;

    let agentKeyForLog = "";
    let harnessForLog = "";
    try {
      const stillTarget = checkTarget();
      agentKeyForLog = stillTarget.key;
      harnessForLog = stillTarget.harness;
      if (stillTarget.status !== "working") {
        return { steered: false, steerMode: "idle" };
      }

      await this.hc.keys(stillTarget.localId, [steerKey]);

      // Deterministic live-screen verification: when a live viewport is attached, confirm the
      // pending terminal queue actually drained instead of assuming a single blind sleep worked.
      const readQueuedCount = async (localId: string, harness: string): Promise<number | null> => {
        const screen = await this.hc.snapshotText(localId, 0).catch(() => "");
        if (!screen) return null;
        return extractTerminalQueuedMessages(screen, harness).length;
      };

      let queuedCount = await readQueuedCount(stillTarget.localId, stillTarget.harness);
      for (let retry = 0; retry < PEER_STEER_VERIFY_MAX_RETRIES && queuedCount !== null && queuedCount > 0; retry += 1) {
        if (verifyIntervalMs > 0) {
          await new Promise((r) => setTimeout(r, verifyIntervalMs));
        }
        const rechecked = checkTarget();
        if (rechecked.status !== "working") {
          return { steered: false, steerMode: "idle" };
        }
        // Re-check once after the brief settle before firing another chord (a slow TUI paint may have just drained).
        queuedCount = await readQueuedCount(rechecked.localId, rechecked.harness);
        if (queuedCount === null || queuedCount === 0) break;
        await this.hc.keys(rechecked.localId, [steerKey]);
        queuedCount = await readQueuedCount(rechecked.localId, rechecked.harness);
      }

      if (queuedCount !== null && queuedCount > 0) {
        this.note("warn", "peer", `active steer (${steerKey}) did not drain terminal queue; peer message left queued`, {
          agent: agentKeyForLog,
          harness: harnessForLog,
          remainingQueued: queuedCount,
        });
        return { steered: false, steerMode: "queued_after_turn" };
      }

      return { steered: true, steerMode: "steer_active" };
    } catch (err) {
      this.note("warn", "peer", `active steer (${steerKey}) failed; peer message left queued`, {
        agent: agentKeyForLog,
        harness: harnessForLog,
        error: err instanceof Error ? err.message : String(err),
      });
      return { steered: false, steerMode: "queued_after_turn" };
    }
  }

  /**
   * Interrupts a busy `hc` terminal and deterministically verifies that it exited `"working"`
   * (checking both `hc.list()` status and live idle-composer screen detection) with bounded
   * escalation for harnesses whose active child tools take multiple frames or a second stop signal to unwind.
   */
  private async interruptHcTerminalAndAwaitIdle(checkTarget: () => Agent): Promise<void> {
    const rawPollMs = this.opts.peerInterruptPollMs;
    const pollMs =
      typeof rawPollMs === "number" && Number.isFinite(rawPollMs)
        ? Math.max(0, rawPollMs)
        : PEER_INTERRUPT_POLL_INTERVAL_MS;

    const isSettledIdle = async (live: Agent): Promise<boolean> => {
      if (live.status !== "working") return true;
      const screen = await this.hc.snapshotText(live.localId, 0).catch(() => "");
      return Boolean(screen && hasIdleComposerScreen(screen, live.harness));
    };

    for (let round = 0; round < PEER_INTERRUPT_MAX_ROUNDS; round += 1) {
      const target = checkTarget();
      if (target.status !== "working") return;
      await this.hc.interrupt(target.localId);
      await this.hc.list();
      this.publishNow();
      if (await isSettledIdle(checkTarget())) return;

      for (let poll = 0; poll < PEER_INTERRUPT_SETTLE_POLLS; poll += 1) {
        if (pollMs > 0) {
          await new Promise((r) => setTimeout(r, pollMs));
        }
        await this.hc.list();
        const after = checkTarget();
        if (await isSettledIdle(after)) {
          this.publishNow();
          return;
        }
      }
    }

    throw new Error("interrupt not acknowledged by target");
  }

  private enqueueSend(
    a: Agent,
    text: string,
    enter: boolean,
    delivery: "auto" | "steer" = "auto",
    expectedTarget?: AgentDeliveryTargetFence,
  ): { id: string; position: number } {
    const id = buildHostScopedQueueId(this.deviceId, ++this.queueSeq, Date.now(), globalThis.crypto?.randomUUID?.().slice(0, 6));
    const fence: AgentDeliveryTargetFence = expectedTarget ?? {
      deviceId: this.deviceId,
      ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}),
      ...(a.programPid ? { programPid: a.programPid } : {}),
      ...(!a.isShell && !isExitedToShell(a) ? { requireAgent: true } : {}),
    };
    const q = this.sendQueues.get(a.key) ?? [];
    let position = q.length;
    if (delivery === "steer" && q.length > 0) {
      // Insert soft-steer right behind the currently draining head so it cuts ahead without killing the turn.
      q.splice(1, 0, { id, text, enter, delivery, expectedTarget: fence });
      position = 1;
    } else {
      q.push({ id, text, enter, delivery, expectedTarget: fence });
    }
    this.sendQueues.set(a.key, q);
    this.queueEvent(a.key, { queueId: id, status: "queued", position, ...(fence.sessionKey ? { sessionKey: fence.sessionKey } : {}) });
    if (q.length === 1) void this.drainSendQueue(a);
    return { id, position };
  }

  private async drainSendQueue(a: Agent): Promise<void> {
    const q = this.sendQueues.get(a.key);
    if (!q) return;
    while (q.length) {
      const item = q[0]!;
      if (item.run) {
        try {
          await item.run();
        } catch {
          /* surfaced to caller promise */
        }
        q.shift();
        continue;
      }
      const evSession = item.expectedTarget?.sessionKey ?? a.sessionKey;
      this.queueEvent(a.key, { queueId: item.id, status: "sending", position: 0, ...(evSession ? { sessionKey: evSession } : {}) });
      try {
        const liveA = this.selfByKey.get(a.key) ?? this.agents.find((x) => x.key === a.key) ?? a;
        const targetCheck = checkAgentDeliveryTarget(item.expectedTarget, { deviceId: this.deviceId, sessionKey: liveA.sessionKey, programPid: liveA.programPid, harness: liveA.harness, isShell: liveA.isShell, exitedToShell: isExitedToShell(liveA) }, { requireOnline: false });
        if (!targetCheck.ok) throw new Error(targetCheck.reason);
        const wasWorking = liveA.status === "working";
        if (liveA.source === "hc") {
          if (liveA.isShell || isExitedToShell(liveA)) throw new Error("agent exited to shell");
          const getCur = () => this.selfByKey.get(a.key) ?? this.agents.find((x) => x.key === a.key);
          await this.hc.send(liveA.localId, item.text, item.enter, {
            harness: liveA.harness,
            dismissSubscreens: true,
            getStatus: () => (getCur() ?? liveA).status,
            checkTarget: () => { const cur = getCur(); if (cur && (cur.isShell || isExitedToShell(cur))) throw new Error("agent exited to shell"); },
          });
          if (item.enter && item.delivery === "steer" && wasWorking) {
            const cap = getHarnessPeerSteerCapability(liveA.harness);
            if (cap.supportsActiveSteering && !cap.activeSteeringInterruptsTools && cap.steerKey) {
              await this.steerHcTerminalActive(
                () => {
                  const live = this.resolve(a.key);
                  assertHcTargetAcceptsInput(live, this.hc.terminals.get(live.localId), {
                    requireForegroundPid: false,
                  });
                  return live;
                },
                cap.steerKey,
              );
            }
          }
        } else {
          await this.herdr.send(liveA.localId, item.text, item.enter);
        }
        if (this.subscreenByAgent.delete(a.key)) this.publish();
        this.queueEvent(a.key, { queueId: item.id, status: "sent", position: 0, ...(evSession ? { sessionKey: evSession } : {}) });
      } catch (e) {
        this.queueEvent(a.key, { queueId: item.id, status: "failed", position: 0, message: (e as Error).message, ...(evSession ? { sessionKey: evSession } : {}) });
      }
      q.shift();
    }
    this.sendQueues.delete(a.key);
  }

  /** Checks every few seconds whether busy agents have taken what was typed into them. */
  private watchWaits(): void {
    if (this.waitTimer) return;
    let busy = false;
    this.waitTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const screen = async (a: Agent) => {
          if (a.source !== "hc" || this.sendQueues.has(a.key)) return undefined;
          const text = (await this.hc.read(a.localId, 0)).text;
          if (!a.isShell && (a.status === "working" || a.status === "blocked")) {
            this.waits.setScreenQueued(a.key, extractTerminalQueuedMessages(text, a.harness));
          }
          return text;
        };
        if (await this.waits.settle(this.agents, async (key) => (await this.uniflo.events(key, 15, undefined, { priority: "background" })).events, Date.now(), screen)) this.publish();
      } finally {
        busy = false;
      }
      if (!this.waits.size && this.waitTimer) {
        clearInterval(this.waitTimer);
        this.waitTimer = null;
      }
    }, 3000);
    this.waitTimer.unref?.();
  }

  private needsReviewBlockScan(a: Agent, rawSig: string): boolean {
    const t = a.source === "hc" ? this.hc.terminals.get(a.localId) : undefined;
    return Boolean(t && !HcAdapter.errored(t) && isAntigravityReviewBlockCandidate({
      harness: HcAdapter.harness(t), status: HcAdapter.status(t), statusKind: HcAdapter.statusKind(t), statusNote: HcAdapter.note(t),
    }) && this.agyReviewBlockGate.needsScan(a.key, rawSig));
  }

  /** Scans working/blocked/recently-idle TUI screens so Ask menus, false-block/working demotions, queues, and subscreens stay synced to Chat UI. */
  private refreshScreenQueues(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.screenQueuesInFlight) {
      this.rescanScreenQueues = true;
      if (!this.screenQueuesTrailing) {
        this.screenQueuesTrailing = this.screenQueuesInFlight.then(() => {
          this.screenQueuesTrailing = null;
          if (!this.rescanScreenQueues || this.stopped) return;
          this.rescanScreenQueues = false;
          return this.refreshScreenQueues();
        });
      }
      return this.screenQueuesTrailing;
    }
    let pass: Promise<void> | null = null;
    pass = this.runRefreshScreenQueues().finally(() => {
      if (this.screenQueuesInFlight === pass) {
        this.screenQueuesInFlight = null;
      }
    });
    this.screenQueuesInFlight = pass;
    return pass;
  }

  private async runRefreshScreenQueues(): Promise<void> {
    if (this.stopped) return;
    if (!this.agents.length) return;
    const now = Date.now();
    const inspectable = this.agents.filter((a) => {
      if (a.dormant || a.isShell || isExitedToShell(a) || a.source !== "hc" || this.sendQueues.has(a.key)) return false;
      if (this.quietRestoredByAddr.has(a.localId)) return false;
      if (
        a.status === "working" ||
        a.status === "blocked" ||
        (a.queued ?? 0) > 0 ||
        this.subscreenByAgent.has(a.key) ||
        this.falseReviewBlockedByAgent.has(a.key) || this.staleBlockedResumedByAgent.has(a.key) ||
        this.needsReviewBlockScan(a, this.rawHcSig(a.localId, a)) ||
        this.falseWorkingByAgent.has(a.key) ||
        this.activeInteractionByAgent.has(a.key) ||
        this.inlineQuotaErrorByAgent.has(a.key) ||
        this.screenSwarmWarningByAgent.has(a.key) ||
        this.unifloTailErrorByAgent.has(a.key) ||
        this.liveQuestionToolByAgent.has(a.key)
      ) {
        return true;
      }
      // Scan newly finished `"done"` turns once per rawSig, and within the recent-send window for post-switch repaints.
      if (a.status === "done") {
        if (now - (this.lastSendAtByAgent.get(a.key) ?? 0) <= RECENT_SEND_RESCAN_WINDOW_MS) return true;
        const sig = this.rawHcSig(a.localId, a);
        const prev = this.scannedIdleSigByAgent.get(a.key);
        if (!prev || prev.sig !== sig) return true;
      }
      // H2: skip idle subscribed terminals unless they had recent input or an unscanned recent transition.
      if (a.status === "idle") {
        const recentSend = now - (this.lastSendAtByAgent.get(a.key) ?? 0) <= RECENT_SEND_RESCAN_WINDOW_MS;
        if (recentSend) return true;
        const lastRaw = this.lastRawStatusByAgent.get(a.key);
        const recentSince = Math.max(
          typeof a.statusSince === "number" ? a.statusSince : 0,
          lastRaw?.status === "idle" ? lastRaw.changedAt : 0,
        );
        if (
          recentSince > 0 &&
          shouldRescanStartupIdleAgent({
            rawSig: this.rawHcSig(a.localId, a),
            hasSessionKey: Boolean(a.sessionKey),
            turn: a.turn ?? 0,
            nowMs: now,
            recentSinceMs: recentSince,
            prevScan: this.scannedIdleSigByAgent.get(a.key),
          })
        ) {
          return true;
        }
      }
      return false;
    });
    const activeKeys = new Set(inspectable.filter((a) => a.status === "working" || a.status === "blocked").map((a) => a.key));
    let changed = this.waits.pruneScreenQueued(activeKeys);
    const inspectableKeys = new Set(inspectable.map((a) => a.key));
    for (const k of [...this.subscreenByAgent.keys()]) {
      if (!inspectableKeys.has(k)) {
        this.subscreenByAgent.delete(k);
        changed = true;
      }
    }
    if (!inspectable.length) {
      if (changed) this.publish();
      return;
    }
    await runBoundedWithYield(inspectable, this.loadCtrl.screenScanConcurrency(), async (a) => {
        try {
          if (!this.hc.terminals.has(a.localId)) return;
          const beforeRawSig = this.rawHcSig(a.localId, a);
          const beforeForegroundGen = this.liveForegroundGenByAgent.get(a.key) ?? 0;
          const modelVersion = this.observedModels.version(a);
          const history = 60, snap = await this.hc.snapshotWithMeta(a.localId, history);
          const text = snap?.text ?? (await this.hc.read(a.localId, history)).text;
          const rawTerm = this.hc.terminals.get(a.localId);
          if (!rawTerm) return;
          const afterRawSig = this.rawHcSig(a.localId, a);
          // CAS guard: discard stale screen scan results when raw terminal state transitioned mid-read.
          if (afterRawSig !== beforeRawSig) return;
          const afterForegroundGen = this.liveForegroundGenByAgent.get(a.key) ?? 0;
          const scanStaleByForeground = afterForegroundGen !== beforeForegroundGen;

          if (this.postSwitchModelRechecks.observeScreenFooter(a, text.trimEnd().split("\n").slice(-MODEL_FOOTER_LINES).join("\n"), endsInPanel(text), modelVersion)) {
            this.modelReads.drop(this.modelReadKey(a));
            changed = true;
          }
          const rawHarness = HcAdapter.harness(rawTerm);
          const rawStatus = HcAdapter.status(rawTerm);
          const rawStatusKind = HcAdapter.statusKind(rawTerm);
          const rawStatusNote = HcAdapter.note(rawTerm);
          const rawErrored = HcAdapter.errored(rawTerm);

          // Channel B: Non-blocking parallel Swarm failure footer warning (independent of working/error status).
          if (syncScreenSwarmWarning(this.screenSwarmWarningByAgent, a.key, detectScreenSwarmWarning(text, { harness: rawHarness }))) {
            changed = true;
          }

          // Priority 0 (Channel A): Inline quota/network/auth/provider error directly on live screen.
          // Unconditionally breaks `foregroundTurnActiveByAgent` deadlocks when an abort skips `turn_end`.
          const inlineErr = scanStaleByForeground ? detectScreenInlineError(text, { harness: rawHarness })
            : this.inlineQuotaRecovery.scan(a, rawTerm, text, rawHarness);
          if (inlineErr) {
            if (scanStaleByForeground) {
              this.scheduleInteractionRescan(300);
            } else {
              if (this.unifloTailErrorByAgent.delete(a.key)) changed = true;
              if (this.foregroundTurnActiveByAgent.delete(a.key)) changed = true;
              if (this.falseReviewBlockedByAgent.delete(a.key) || this.staleBlockedResumedByAgent.delete(a.key)) changed = true;
              this.agyReviewBlockGate.clear(a.key);
              if (this.falseWorkingByAgent.delete(a.key)) changed = true;
              this.falseWorkingNotedByAgent.clear(a.key);
              if (this.activeInteractionByAgent.delete(a.key)) changed = true;
              if (this.liveQuestionToolByAgent.delete(a.key)) changed = true;
              if (this.subscreenByAgent.delete(a.key)) changed = true;
              const prevErr = this.inlineQuotaErrorByAgent.get(a.key);
              if (!isSameScreenInlineError(prevErr?.error, inlineErr)) {
                this.inlineQuotaErrorByAgent.set(a.key, { rawSig: beforeRawSig, error: inlineErr });
                changed = true;
                const isQuota = isQuotaOrRateLimitErrorKind(inlineErr.kind);
                if (this.inlineErrorNotedByAgent.shouldEmit(a.key, inlineErr)) {
                  this.note("warn", isQuota ? "hc.inline_quota_error" : "hc.inline_error",
                    `detected inline ${inlineErr.kind} error on ${a.localId} (${rawHarness}): ${inlineErr.statusNote}`,
                    { agent: a.key, harness: rawHarness, kind: inlineErr.kind });
                  if (isQuota && !process.env.NODE_TEST_CONTEXT) void this.getQuotaRecovery().maybeAutoSwitchForHarness(rawHarness);
                }
              } else if (prevErr && prevErr.rawSig !== beforeRawSig) {
                this.inlineQuotaErrorByAgent.set(a.key, { rawSig: beforeRawSig, error: inlineErr });
              }
            }
            if (rawStatus === "idle" || rawStatus === "done") {
              this.scannedIdleSigByAgent.set(a.key, { sig: beforeRawSig, settled: true, at: Date.now() });
            }
            return;
          }
          this.inlineErrorNotedByAgent.clear(a.key);
          if (this.inlineQuotaErrorByAgent.delete(a.key)) {
            changed = true;
          }
          if (rawErrored) {
            this.foregroundTurnActiveByAgent.delete(a.key);
          }

          // Positive Ask / approval / auth detection strictly supersedes false-block / false-working demotion.
          const detected = this.liveQuestionToolByAgent.screen(a, beforeRawSig, rawErrored
            ? null : detectScreenInteraction(text, { harness: rawHarness, rawStatusKind }));
          const idleText = snap ? idleComposerText(rawHarness, snap, history) : text;
          const screenSettled = Boolean(detected) || hasIdleComposerScreen(idleText, rawHarness);
          if (rawStatus === "idle" || rawStatus === "done") {
            this.scannedIdleSigByAgent.set(a.key, {
              sig: beforeRawSig,
              settled: rawStatus === "done" ? true : screenSettled,
              at: Date.now(),
            });
            if (rawStatus === "idle" && !screenSettled && !a.sessionKey && (a.turn ?? 0) === 0) {
              this.scheduleInteractionRescan(550);
            }
          }
          if (detected) {
            const isReviewBlockCand = !rawErrored && isAntigravityReviewBlockCandidate({
              harness: rawHarness, status: rawStatus, statusKind: rawStatusKind, statusNote: rawStatusNote,
            });
            if (isReviewBlockCand && this.agyReviewBlockGate.confirmRealBlock(a.key, beforeRawSig)) changed = true;
            if (this.falseReviewBlockedByAgent.delete(a.key) || this.staleBlockedResumedByAgent.delete(a.key)) changed = true;
            if (this.falseWorkingByAgent.delete(a.key)) changed = true;
            if (this.subscreenByAgent.delete(a.key)) changed = true;
            const prevInter = this.activeInteractionByAgent.get(a.key);
            if (
              !prevInter ||
              prevInter.rawSig !== beforeRawSig ||
              JSON.stringify(prevInter.interaction) !== JSON.stringify(detected)
            ) {
              this.activeInteractionByAgent.set(a.key, { rawSig: beforeRawSig, interaction: detected });
              changed = true;
              if (!a.sessionKey && (a.turn ?? 0) === 0) {
                this.note("info", "hc.startup_gate", `detected startup ${detected.kind} gate on ${a.localId} (${rawHarness})`, {
                  agent: a.key,
                  harness: rawHarness,
                  kind: detected.kind,
                });
              }
            }
          } else {
            if (this.activeInteractionByAgent.delete(a.key)) changed = true;
            const pending = this.liveQuestionToolByAgent.get(a.key);
            if (pending && (!pending.async || (rawStatus !== "working" && rawStatus !== "blocked")) &&
                !scanStaleByForeground && hasIdleComposerScreen(idleText, rawHarness)) {
              this.liveQuestionToolByAgent.delete(a.key);
              changed = true;
            }
            const isReviewBlockCand = !rawErrored && isAntigravityReviewBlockCandidate({
              harness: rawHarness, status: rawStatus, statusKind: rawStatusKind, statusNote: rawStatusNote,
            });
            if (isFalseBlockedCandidate({ harness: rawHarness, status: rawStatus, statusKind: rawStatusKind, errored: rawErrored, isShell: a.isShell })) {
              const isFalseBlock = isFalseBlockedState({
                harness: rawHarness, status: rawStatus, statusKind: rawStatusKind, statusNote: rawStatusNote,
                errored: rawErrored, isShell: a.isShell, screen: idleText,
              });
              if (isFalseBlock) {
                if (scanStaleByForeground) {
                  this.scheduleInteractionRescan(300);
                } else {
                  if (isReviewBlockCand) this.agyReviewBlockGate.markDemoted(a.key, beforeRawSig);
                  this.staleBlockedResumedByAgent.delete(a.key);
                  if (this.falseReviewBlockedByAgent.get(a.key) !== beforeRawSig) {
                    this.falseReviewBlockedByAgent.set(a.key, beforeRawSig);
                    changed = true;
                    this.note("info", "hc.false_block", `demoted false ${rawHarness} blocked state on ${a.localId} -> ${demotedFinishedStatus(rawTerm)}`, { agent: a.key });
                  }
                }
              } else {
                if (isReviewBlockCand) {
                  if (scanStaleByForeground) this.scheduleInteractionRescan(300);
                  else if (this.agyReviewBlockGate.confirmRealBlock(a.key, beforeRawSig)) changed = true;
                }
                if (this.falseReviewBlockedByAgent.delete(a.key)) changed = true;
              }
            } else {
              this.agyReviewBlockGate.clear(a.key);
              if (this.falseReviewBlockedByAgent.delete(a.key)) changed = true;
            }
            if (rawStatus === "working" && isFalseWorkingCandidateHarness(rawHarness)) {
              const currentSessionKey = this.selfByKey.get(a.key)?.sessionKey ?? a.sessionKey;
              if (this.hasActiveForegroundTurn(a.key, currentSessionKey)) {
                this.falseWorkingNotedByAgent.clear(a.key);
                if (this.falseWorkingByAgent.delete(a.key)) changed = true;
              } else {
                const isFalseWork = isFalseWorkingState({
                  harness: rawHarness,
                  status: rawStatus,
                  screen: text,
                });
                if (isFalseWork) {
                  if (scanStaleByForeground) {
                    this.scheduleInteractionRescan(300);
                  } else {
                    const demotedTarget = demotedFinishedStatus(rawTerm);
                    if (this.falseWorkingByAgent.get(a.key) !== beforeRawSig) {
                      this.falseWorkingByAgent.set(a.key, beforeRawSig);
                      changed = true;
                    }
                    if (this.falseWorkingNotedByAgent.recordFalseWorking(a.key, demotedTarget)) {
                      this.note(
                        "info",
                        "hc.false_working",
                        `demoted false ${rawHarness} "working" state (footer idle) on ${a.localId} -> ${demotedTarget}`,
                        { agent: a.key },
                      );
                    }
                  }
                } else {
                  if (!scanStaleByForeground) {
                    this.falseWorkingNotedByAgent.recordNotFalseWorking(a.key);
                  }
                  if (this.falseWorkingByAgent.delete(a.key)) {
                    changed = true;
                  }
                }
              }
            } else {
              this.falseWorkingNotedByAgent.clear(a.key);
              if (this.falseWorkingByAgent.delete(a.key)) changed = true;
            }
          }
          if (
            !this.falseWorkingByAgent.has(a.key) &&
            !this.falseReviewBlockedByAgent.has(a.key) &&
            (a.status === "working" || a.status === "blocked" || Boolean(detected))
          ) {
            if (this.waits.setScreenQueued(a.key, extractTerminalQueuedMessages(text, a.harness))) {
              changed = true;
            }
          } else if (this.waits.setScreenQueued(a.key, [])) {
            changed = true;
          }
          const fgArgv = rawTerm.foreground?.argv;
          this.portal.inspectScreenForOAuth(a, text, fgArgv);
          if (!detected) {
            const sub = this.hc.detectSubscreenFromSnapshot(a.localId, { text, altScreen: snap?.altScreen });
            if (sub) {
              if (this.subscreenByAgent.get(a.key) !== sub) {
                this.subscreenByAgent.set(a.key, sub);
                changed = true;
              }
            } else if (this.subscreenByAgent.delete(a.key)) {
              changed = true;
            }
          }
        } catch {
          if (this.needsReviewBlockScan(a, this.rawHcSig(a.localId, a))) this.scheduleInteractionRescan(500);
        }
      }, { shouldStop: () => this.stopped });
    if (changed) this.publish();
  }

  /** A caller's name for the log. */
  private who(from: string): string {
    return from === "relay" ? "assistant" : (this.devices.get(from)?.name ?? from);
  }

  /** Accepts a full agent key or a bare local id (t42) on this host. */
  private resolve(agent: unknown): Agent {
    if (typeof agent !== "string" || !agent) throw new RpcFailure("bad_request", "agent is required");
    const parsed = parseAgentKey(agent);
    if (parsed && parsed.deviceId !== this.deviceId) throw new RpcFailure("not_found", "这个 agent 不在这台电脑上");
    // Published opaque keys also exist on older local inventories. Only exact
    // local matches are authoritative; never reinterpret another device's key.
    const found = this.agents.find((a) => parsed ? a.key === agent :
      a.key === agent && a.deviceId === this.deviceId ? true :
      agent.startsWith("hc:") ? a.source === "hc" && a.localId === agent.slice(3) : a.localId === agent);
    if (!found) throw new RpcFailure("not_found", "找不到这个 agent，可能已经关掉了");
    return found;
  }

  /** All entry points join the same launch, even if a status update arrives before the child is ready. */
  private wakeDormantAgent(a: Agent): Promise<WakeBinding> {
    const current = this.waking.get(a.key);
    if (current) {
      if (a.sessionKey && current.initial.sessionKey !== a.sessionKey) throw new RpcFailure("conflict", "会话已切换");
      return current.promise;
    }
    const promise = this.sessionRestorer.wakeInPlace(a).then(terminal => {
      this.publishNow();
      const agent = this.resolve(a.key);
      if (agent.dormant || agent.isShell || agent.exitedToShell || !agent.programPid ||
          agent.programPid !== terminal.foreground?.pid || agent.sessionKey !== a.sessionKey ||
          agent.sessionClearedAt !== a.sessionClearedAt) throw new RpcFailure("conflict", "原会话已切换");
      return { agent, terminal };
    }).catch(error => {
      // A child waiting on a real prompt must replace the sleeping snapshot even if no text was sent.
      this.quietRestoredByAddr.delete(a.localId);
      this.publishNow();
      throw error;
    }).finally(() => { this.waking.delete(a.key); });
    this.waking.set(a.key, { initial: a, promise });
    return promise;
  }

  /** A delivery may race the first child snapshot or initial session bind. */
  private matchesWakeRecipient(ref: PeerAgentRef, live: Agent): boolean {
    if (matchesPeerInstance(ref, peerRef(live))) return true;
    const pending = this.waking.get(live.key);
    return !!pending && matchesPeerInstance(ref, peerRef(pending.initial)) && (!live.sessionKey || live.sessionKey === ref.sessionKey);
  }

  /** Preserve the verified child across queue waits, attachment, paste and Enter. */
  private async sendAwoken(wake: WakeBinding, text: string, enter: boolean, check?: () => void): Promise<void> {
    const { agent, terminal } = wake;
    const expectedId = sessionIdFromKey(agent.sessionKey);
    const hadArgv = !!extractSessionIdFromArgv(terminal.foreground?.argv);
    const checkTarget = () => {
      check?.();
      const current = this.resolve(agent.key);
      const term = this.hc.terminals.get(agent.localId);
      const currentId = extractSessionIdFromArgv(term?.foreground?.argv);
      const reset = this.sessionClearedByAgent.get(agent.key);
      if ((reset && reset.at !== agent.sessionClearedAt) || ((hadArgv || currentId) && currentId !== expectedId) ||
          this.stopped || !term || !matchesPty(term, terminal, agent.harness) || term.state === "finished" ||
          term.foreground?.pid !== agent.programPid ||
          current.dormant || current.isShell || current.exitedToShell ||
          !matchesPeerInstance(peerRef(agent), peerRef(current))) throw new RpcFailure("conflict", "目标会话已变化或暂时无法接收消息");
      assertHcTargetAcceptsInput(current, term, {
        makeError: () => new RpcFailure("conflict", "目标会话已变化或暂时无法接收消息"),
      });
    };
    let pasted = false;
    const verifyForeground = async () => {
      const [screen] = await Promise.all([this.hc.snapshotWithMeta(agent.localId, 0), this.hc.list()]);
      checkTarget();
      if (!wakeEditorReady(screen?.ansi ?? "", agent.harness, pasted ? text : undefined)) {
        throw new RpcFailure("conflict", "请先处理终端中的输入或确认提示");
      }
      pasted = true;
    };
    checkTarget();
    await this.hc.send(agent.localId, text, enter, { harness: agent.harness, checkTarget, verifyForeground }, terminal);
    this.quietRestoredByAddr.delete(agent.localId);
  }

  /**
   * Single-flight `hc.list()` + `collect()` refresh so a `files.list` arriving milliseconds
   * after a split pane creates a new local `hc` terminal resolves it cleanly instead of flashing `not_found`.
   */
  private refreshHcAgentsOnce(): Promise<void> {
    if (this.stopped || !this.sources.includes("hc") || typeof this.hc.list !== "function") return Promise.resolve();
    if (this.filesListHcRefreshInFlight) return this.filesListHcRefreshInFlight;
    let pass: Promise<void> | null = null;
    pass = (async () => {
      try {
        await this.hc.list();
        this.agents = this.collect();
        this.publishNow();
      } catch {
        // Ignore transient hc.list errors; the caller's retry resolve() surfaces not_found cleanly.
      } finally {
        if (this.filesListHcRefreshInFlight === pass) {
          this.filesListHcRefreshInFlight = null;
        }
      }
    })();
    this.filesListHcRefreshInFlight = pass;
    return pass;
  }

  /** Fast sync `resolve()` with one single-flight `hc.list()` refresh (+ trailing retry) on local `hc` miss. */
  private async resolveOrRefreshHc(agent: unknown): Promise<Agent> {
    try {
      return this.resolve(agent);
    } catch (e) {
      if (!(e instanceof RpcFailure) || e.code !== "not_found" || !shouldRefreshHcOnResolveMiss(agent, this.deviceId, this.sources)) throw e;
      const joinedExisting = this.filesListHcRefreshInFlight !== null;
      await this.refreshHcAgentsOnce();
      try {
        return this.resolve(agent);
      } catch (retryErr) {
        if (joinedExisting && retryErr instanceof RpcFailure && retryErr.code === "not_found") {
          await this.refreshHcAgentsOnce();
          return this.resolve(agent);
        }
        throw retryErr;
      }
    }
  }

  private async sessionTarget(agent: string, sub?: unknown): Promise<SessionTarget | null> {
    const prior = await this.resolveOrRefreshHc(agent);
    let stamp = prior.sessionKey ? sessionOwner(prior) : undefined;
    let lineage: SessionTarget["lineage"];
    const key = await this.sessionOf(agent, sub, (a, proof) => { stamp = sessionOwner(a); lineage = proof; });
    if (!key) return null;
    const bound = this.resolve(agent);
    const owner = sessionOwner(bound);
    if ((stamp && stamp !== owner) || ((prior.programPid !== undefined || prior.sessionKey !== undefined) && prior.programPid !== bound.programPid) ||
        prior.sessionClearedAt !== bound.sessionClearedAt || (!sub && key !== bound.sessionKey))
      throw new RpcFailure("conflict", "会话已切换，请重新读取");
    const target = { agent: bound, key, owner, lineage };
    requireSessionOwner(target, bound);
    return target;
  }

  private async readSessionPage(key: string, limit: number, before?: string, opts?: { bypassCache?: boolean; clientTimeoutMs?: number }): Promise<EventsPageResult> {
    const page = await this.uniflo.events(key, limit, before, opts);
    return this.deliverables.mergeIntoPage(key, scopedSessionPage(page, e => this.uniflo.belongsToSession(key, e.session)), { before });
  }

  private dropMissingSession({ key, owner, agent }: SessionTarget): void {
    const current = this.agents.find(x => x.key === agent.key);
    if (!current || current.sessionKey !== key || sessionOwner(current) !== owner) return;
    const pid = (current.source === "hc" ? this.hc.terminals.get(current.localId)?.foreground?.pid : undefined) ?? current.programPid;
    this.uniflo.discardMissingSession(key, current, pid);
    if (current.programPid) this.sessionHints.invalidatePid(current.programPid);
    this.codexScreenHints.delete(current.key);
    const { sessionKey: _, ...unbound } = current;
    const previous = this.agents;
    this.agents = previous.map(x => x === current ? unbound : x);
    this.selfByKey.set(current.key, unbound);
    this.reconcileStreams(previous, this.agents);
    if (this.hc.terminals.size || this.herdr.agents.length) this.publish();
    if (!this.stopped && this.sources.includes("uniflo")) void this.sessionOf(agent.key, undefined).catch(() => {});
  }

  /**
   * Session to read for an agent: its own, or `sub` when that subagent session
   * really descends from it, so a viewer cannot read arbitrary sessions.
   */
  private async sessionOf(agent: unknown, sub: unknown, bound?: (a: Agent, proof?: SessionTarget["lineage"]) => void): Promise<string | null> {
    let a = this.resolve(agent);
    if (!a.sessionKey && !a.isShell && !isExitedToShell(a) && !this.stopped && this.sources.includes("uniflo")) {
      const rawPid =
        (a.source === "hc" ? this.hc.terminals.get(a.localId)?.foreground?.pid : undefined) ?? a.programPid;
      const discovered = this.uniflo.discovery(a, rawPid);
      if (!discovered) return null;
      await this.sessionBindInflight.join(a, rawPid, async (forced, local) => {
          for (const { pid } of local) this.sessionHints.invalidatePid(pid);
          const probes = new Set(local.map((item) => item.pid));
          const unbound = this.collectDarwinFdTargets(this.agents.filter(x => !x.sessionKey)).filter(x => !probes.has(x.pid));
          await Promise.all([
            forced.length && this.sessionHints.refreshDarwinFds(forced, { force: true }).catch(() => false),
            unbound.length && this.sessionHints.refreshDarwinFds(unbound, { force: false }).catch(() => false),
            ...local.map(({ harness, pid, agentKey }) => this.sessionHints.refreshLocalHint(harness, pid, { agentKey }).catch(() => false)),
            this.uniflo.refreshForBinding().catch(() => undefined),
          ]);
          for (const { harness, pid, agentKey } of local) {
            const hint = this.sessionHints.key(harness, undefined, pid, { agentKey });
            if (hint) this.uniflo.clearNamedWait(hint);
          }
          const previous = this.agents;
          if (this.hc.terminals.size > 0 || this.herdr.agents.length > 0) {
            this.agents = this.collect();
            this.publish();
          } else if (this.agents.length > 0) {
            const pids = new Map<string, number | undefined>(this.agents.map((x) => [x.key, x.programPid]));
            const retryHints = new Map<string, string>();
            for (const x of this.agents) {
              if (x.isShell || isExitedToShell(x)) continue;
              const k = this.sessionHints.key(harnessId(x.harness), undefined, x.programPid, { agentKey: x.key });
              if (k) retryHints.set(x.key, k);
            }
            this.agents = this.uniflo.enrich(this.agents, pids, retryHints, new Map(), new Map(), undefined, this.sessionClearedByAgent);
          }
          this.reconcileStreams(previous, this.agents);
      });
      discovered();
      a = this.resolve(agent);
      const screenHint = !a.sessionKey ? this.refreshCodexScreenHint(a, true) : undefined;
      if (screenHint) {
        await screenHint;
        // If the process or title changed during the snapshot, read the replacement once.
        await this.refreshCodexScreenHint(a, true);
        this.publishNow();
        a = this.resolve(agent);
      }
    }
    if (!a.sessionKey) {
      if (!a.isShell && !isExitedToShell(a) && !this.stopped) {
        const h = harnessId(a.harness);
        const rawPid = (a.source === "hc" ? this.hc.terminals.get(a.localId)?.foreground?.pid : undefined) ?? a.programPid;
        const fdSupported = isFdSupportedHarness(h);
        const diag = evaluateSessionUnboundDiag({
          agent: a, agents: this.agents, sessions: this.uniflo.sessions, rawPid, fdSupported,
          hasFdHit: Boolean(fdSupported && rawPid && this.sessionHints.fdSession(h, rawPid)),
          unifloAvailable: this.sources.includes("uniflo"), clearedRecently: this.sessionClearedByAgent.has(a.key),
          isExited: isExitedToShell, deduper: this.sessionBindDiag,
        });
        if (diag) this.note(diag.level, "session.bind", "session bind unresolved", diag.fields);
      }
      return null;
    }
    this.sessionBindDiag.clear(a.key);
    if (a.sessionKey === this.sessionClearedByAgent.get(a.key)?.prevSessionKey) return null;
    if (sub === undefined || sub === null || sub === "") { bound?.(a); return a.sessionKey; }
    if (typeof sub !== "string") throw new RpcFailure("bad_request", "sub must be a session key");
    const owner = sessionOwner(a);
    let ok = false;
    try {
      ok = await this.uniflo.descends(sub, a.sessionKey, proof => bound?.(a, proof));
    } catch {
      ok = false;
    }
    if (sessionOwner(this.resolve(agent)) !== owner) throw new RpcFailure("conflict", "父会话已切换，请重新读取");
    if (!ok) throw new RpcFailure("forbidden", "这个子会话不属于这个 agent");
    return sub;
  }

  /** Folders worth offering for a new agent: spaces', live agents', recent sessions'. */
  private suggestFolders(extra: Array<string | undefined>): string[] {
    const home = homedir();
    const seen = new Set<string>();
    const out: string[] = [];
    const recent = [...this.uniflo.sessions].sort((a, b) => b.updated_at - a.updated_at).map((s) => s.cwd);
    for (const f of [...extra, ...this.agents.map((a) => a.cwd), ...recent]) {
      if (!f || f === "/") continue;
      let abs: string;
      try {
        abs = checkFolder(f);
      } catch {
        continue;
      }
      if (abs === "/" || seen.has(abs)) continue;
      seen.add(abs);
      const label = shortHome(abs, home);
      if (label) out.push(label);
      if (out.length >= 16) break;
    }
    return out;
  }

  private requireOwner(from: string, write = true): void {
    if (write) this.writable();
    const viewer = this.devices.get(from);
    if (this.stopped || (this.opts.allow?.length && !this.opts.allow.includes(from)) ||
        (from !== this.deviceId && (!this.connected || viewer?.kind !== "viewer" || !viewer.online))) {
      throw new RpcFailure("forbidden", "需要来自已配对操控端的有效授权");
    }
  }

  private readonly serverMigration = new ServerMigrationManager({ authorize: (from) => this.requireOwner(from, true), getConfig: () => this.opts.config, getConfigPath: () => this.opts.configPath ?? CONFIG_PATH, getPreservedAgentCount: () => this.agents.length, log: (m) => this.log(m), ...createHostRelayCutoverHandlers({ getWs: () => this.ws, getWelcomed: () => this.welcomedSocket, setWs: (ws, welcomed) => { this.ws = ws; this.welcomedSocket = welcomed; }, setMigrating: (v) => { this.migratingServer = v; }, setWaiter: (w) => { this.welcomeWaiter = w; }, applyConfig: (cfg) => { Object.assign(this.opts.config, cfg); this.deviceId = cfg.deviceId; }, connect: () => this.connect(), publishNow: () => this.publishNow(), publishBootstrap: () => this.direct.publishLocalBootstrap(), detachSocket: (ws) => detachPreviousRelaySocket(ws) }) });
  private readonly workspaceImports = new WorkspaceImports({
    scope: (from, write) => {
      this.requireOwner(from, write);
      return JSON.stringify([this.deviceId, from, this.devices.get(from)?.createdAt]);
    },
    policy: () => ({ privateDirs: this.privateDirs, filesDir: this.filesDir }),
    core: () => this.sources.includes("hc") ? this.hc : undefined,
    invalidate: () => { this.appSpacesReads.clear(); this.app.invalidateSpaces(); },
  });

  private idleTarget(key: string, ownQueue = false) {
    const matches = this.agents.filter(a => a.key === key && a.deviceId === this.deviceId);
    const agent = matches.length === 1 ? matches[0] : undefined;
    const terminal = agent && this.hc.terminals.get(agent.localId);
    if (!terminal || !agent) return;
    const clear = this.sessionClearedByAgent.get(key);
    if (clear && clear.at !== agent.sessionClearedAt) return;
    const busy = (ownQueue ? this.sendQueues.get(key)?.length !== 1 : this.sendQueues.has(key)) || this.waking.has(key) ||
      this.activeInteractionByAgent.has(key) || this.subscreenByAgent.has(key) ||
      this.foregroundTurnActiveByAgent.has(key) || this.liveQuestionToolByAgent.has(key) || this.inlineQuotaErrorByAgent.has(key) || this.unifloTailErrorByAgent.has(key) ||
      [...this.hc.terminals.values()].some(t => t.parent === agent.localId && t.state !== "finished");
    return { agent, terminal, busy, ongoingGoal: this.ongoingGoals.getActive(ongoingGoalIdentity(agent, terminal.created_ms)), activityRevision: this.liveForegroundGenByAgent.get(key) ?? 0 };
  }
  private readonly ongoingGoals = new OngoingGoalGuardRegistry();
  private readonly projectHandoff = new ProjectHandoff({
    source: () => ({
      deviceId: this.deviceId, privateDirs: this.privateDirs, filesDir: this.filesDir, agents: () => this.agents,
      core: this.sources.includes("hc") && !this.stopped ? this.hc : undefined,
      writable: !this.opts.readOnly, connected: this.connected, connection: this.ws,
    }),
    live: (key, own) => this.idleTarget(key, own),
    serialize: (a, run) => this.enqueueSerializedTask(a, "project handoff", run),
  });
  private readonly idleClose = new GuardedIdleClose({
    backend: () => this.opts.readOnly || !this.sources.includes("hc") ? undefined : this.opts.guardedIdleClose,
    authorize: from => this.requireOwner(from),
    live: key => this.idleTarget(key),
    closed: (key, snapshot) => {
      const term = this.hc.terminals.get(snapshot.localId);
      if (term?.created_ms !== snapshot.createdAt || term.foreground?.pid !== snapshot.programPid ||
          this.agents.some(a => a.key === key && (a.sessionKey !== snapshot.sessionKey || (a.sessionClearedAt ?? 0) !== snapshot.clearBoundaryTs))) return;
      this.hc.terminals.delete(snapshot.localId);
      this.appSpacesReads.clear();
      this.sessionRestorer.forgetTerminal(snapshot.localId);
      this.lastTerminalResizeSeq.delete(key);
      this.ongoingGoals.forget(key);
      this.closeStreamsForAgent(key, "终端已被关闭");
      this.publish();
    },
  });

  private writable(): void {
    if (this.opts.readOnly) throw new RpcFailure("forbidden", "这台电脑开了只读模式");
  }

  /**
   * Whole-computer session access (any session, not only a live agent's) is for
   * the assistant on the relay; phones and other computers keep `session.events`.
   */
  private assistantOnly(from: string): void {
    if (from !== "relay") throw new RpcFailure("forbidden", "只有助理可以查这台电脑的全部会话");
    if (!this.sources.includes("uniflo")) throw new RpcFailure("unsupported", "这台电脑没有运行 Uniflo，查不了会话记录");
  }

  /**
   * Enforces `MAX_CONCURRENT_PTYS` accounting for both active `hc` terminals and in-flight spawns
   * (`this.creatingPtys`) so concurrent `agent.create` / `sessions.resume` / `restore.resume`
   * bursts cannot exceed the per-host PTY cap via TOCTOU.
   */
  private assertPtyCapacity(): void {
    const activePtys = this.hc.terminals.size;
    if (activePtys + this.creatingPtys >= MAX_CONCURRENT_PTYS) {
      throw new RpcFailure("bad_request", `当前主机活跃终端数已达上限 (${MAX_CONCURRENT_PTYS})，请先关闭闲置终端后再新建`);
    }
  }

  /**
   * Best-effort workspace trust pre-seeding for shell commands (`hrp agents send --raw`, etc.)
   * before injecting into the PTY, so Codex / Claude / Gemini start without blocking on
   * interactive folder-trust dialogs even after `cd <worktree>` or two-step `cd` + launch.
   */
  private async preTrustShellCommand(a: Agent, text: string, enter: boolean): Promise<void> {
    if (!enter) return;
    if (!this.shellCwdHints) this.shellCwdHints = new Map();
    try {
      const liveTerm = a.source === "hc" ? this.hc?.terminals?.get(a.localId) : undefined;
      let observedCwd = liveTerm?.cwd || a.cwd || undefined;
      const prevHint = this.shellCwdHints.get(a.key);
      const useHint = Boolean(prevHint && observedCwd === prevHint.observedTerminalCwd);
      let baseCwd = (useHint ? prevHint!.cwd : observedCwd) || homedir();
      const prevCwd = useHint ? prevHint!.prevCwd : undefined;

      // If launching a trust-gated CLI in the shell's current directory without a tracked hint,
      // refresh `hc` once so any interactive `cd` performed directly in that terminal is observed.
      if (!useHint && a.source === "hc" && typeof this.hc?.list === "function") {
        const preview = analyzeShellCommandForTrust(text, baseCwd, { prevCwd, env: process.env });
        if (preview.launches.some((l) => l.cwd === baseCwd)) {
          await this.hc.list().catch(() => {});
          const refreshed = this.hc.terminals.get(a.localId)?.cwd;
          if (refreshed) {
            observedCwd = refreshed;
            baseCwd = refreshed;
          }
        }
      }

      const plan = await prepareShellCommandTrust(text, baseCwd, {
        prevCwd,
        env: process.env,
      });

      if (plan.finalCwd !== baseCwd || plan.finalPrevCwd !== prevCwd) {
        if (this.shellCwdHints.size >= Host.MAX_SHELL_CWD_HINTS) {
          const oldest = this.shellCwdHints.keys().next().value;
          if (oldest !== undefined) this.shellCwdHints.delete(oldest);
        }
        this.shellCwdHints.set(a.key, {
          cwd: plan.finalCwd,
          ...(plan.finalPrevCwd ? { prevCwd: plan.finalPrevCwd } : {}),
          observedTerminalCwd: observedCwd,
        });
      } else if (prevHint && !useHint) {
        this.shellCwdHints.delete(a.key);
      }
    } catch {
      // Never block shell input if workspace trust files cannot be updated.
    }
  }

  /**
   * A new terminal through the desktop app; where there is none (herdr-core alone, as on
   * Windows or a server) one of hc's own, outside any space. `direct` says which it was.
   */
  private async newTerminal(
    viaApp: (generation?: string) => Promise<{ space: string; tab: string; terminal: string }>,
    argv: string[],
    folder: string | undefined,
    docFallbackOpts?: { space?: string; spaceName?: string; tabName?: string },
    receipt?: { terminal?: HcTerminal },
  ): Promise<{ space: string; tab: string; terminal: string; direct: boolean }> {
    this.assertPtyCapacity();
    this.creatingPtys += 1;
    try {
      const generation = this.sessionBindings.begin(this.hrpEnabled, argv);
      let closedWindowFallback = false;
      if (Date.now() < this.herdrWindowClosedUntil) {
        closedWindowFallback = true;
      } else {
        try {
          const res = await runFastViaApp("space.new", () => viaApp(generation), HERDR_APP_CREATE_TIMEOUT_MS);
          this.sessionBindings.attach(res.terminal, generation);
          this.herdrWindowClosedUntil = 0;
          return { ...res, direct: false };
        } catch (e) {
          if (e instanceof NoDesktopApp) {
            // Standalone herdr-core (Windows / servers) without a desktop app.
          } else if (isHerdrWindowClosedError(e) || isHerdrCommandTimeoutError(e)) {
            this.herdrWindowClosedUntil = Date.now() + HERDR_WINDOW_CLOSED_BACKOFF_MS;
            closedWindowFallback = true;
          } else {
            throw new RpcFailure("unsupported", (e as Error).message);
          }
        }
      }
      try {
        const resolvedCwd = folder ?? checkFolder("~");
        const portalEnv = this.portal.isHookRunning() ? this.portal.childEnv() : undefined;
        const spawnPromise = this.hc.spawnTerminal(argv, resolvedCwd, portalEnv, { returnToShell: true, receipt, generation });
        const docPromise = closedWindowFallback
          ? this.hc
              .docGet("herdr-app")
              .catch(() => null)
              .then((doc) => doc ?? this.app.readHerdrDocFromDisk())
          : Promise.resolve(null);
        const [terminal, rawDoc] = await Promise.all([spawnPromise, docPromise]);
        this.sessionBindings.attach(terminal, generation, receipt?.terminal);
        const val = rawDoc?.value;
        const closedDoc =
          rawDoc &&
          val &&
          typeof val === "object" &&
          !Array.isArray(val) &&
          Array.isArray((val as { spaces?: unknown }).spaces) &&
          typeof this.hc.docSet === "function"
            ? rawDoc
            : null;
        if (closedDoc) {
          try {
            const placed = await this.app.createInDocWhenWindowClosed(
              {
                ...docFallbackOpts,
                folder: resolvedCwd,
                terminal,
                initialDoc: closedDoc,
              },
              this.hc,
            );
            this.note("info", "create", `herdr window closed: started ${argv[0] ? base(argv[0]) : "a shell"} as ${terminal} in doc space ${placed.space}`);
            return { space: placed.space, tab: placed.tab, terminal, direct: true };
          } catch {
            // Fall through cleanly if `hc doc set` is unsupported (e.g. older hc binary).
          }
        }
        const spaceId = docFallbackOpts?.space?.trim() || "";
        const spaceLabelName =
          docFallbackOpts?.spaceName?.trim() ||
          (spaceId ? this.names?.spaces.get(spaceId) : undefined) ||
          "";
        const tabLabelName = docFallbackOpts?.tabName?.trim() || "";
        const whereLabel = spaceLabelName ? (tabLabelName ? `${spaceLabelName} / ${tabLabelName}` : spaceLabelName) : "";
        if ((spaceId || whereLabel) && this.hc.label) {
          await this.hc
            .label(terminal, {
              ...(spaceId ? { "herdr.space": spaceId } : {}),
              ...(whereLabel ? { where: whereLabel } : {}),
            })
            .catch(() => {});
        }
        this.note("info", "create", `hc headless: started ${argv[0] ? base(argv[0]) : "a shell"} as ${terminal} with hc run`);
        return { space: spaceId, tab: "", terminal, direct: true };
      } catch (e) {
        throw new RpcFailure("unsupported", (e as Error).message);
      }
    } finally {
      this.creatingPtys = Math.max(0, this.creatingPtys - 1);
    }
  }

  private needApp(): void {
    if (!this.sources.includes("hc")) throw new RpcFailure("unsupported", "这台电脑没有装桌面 herdr");
  }

  /** The file view's own refusals keep their code; anything else is an internal error. */
  private async files<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof FilesError) throw new RpcFailure(e.code, e.message);
      if (e instanceof FileReadDeadlineError) throw new RpcFailure("timeout", e.message);
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new RpcFailure("not_found", "没有这个文件或目录");
      if (code === "EACCES" || code === "EPERM") throw new RpcFailure("forbidden", "没有权限读它");
      throw e;
    }
  }

  /** Coalesces concurrent identical `files.list` scans into 1 disk read to prevent multi-pane thundering herds. */
  private listFilesSingleFlight(
    scope: "host" | "agent",
    resolvedRoot: string | undefined,
    p: { path?: string; hidden?: boolean; all?: boolean; limit?: number },
    opts: Parameters<typeof listFiles>[2],
  ): Promise<RpcResult<"files.list">> {
    const normRoot = resolvedRoot ? resolve(resolvedRoot) : "";
    const normPath = typeof p.path === "string" ? p.path : "";
    const normLimit =
      typeof p.limit === "number" && Number.isFinite(p.limit)
        ? Math.min(FILES_LIMITS.listMax, Math.max(1, Math.floor(p.limit)))
        : FILES_LIMITS.list;
    const key = `${scope}\0${normRoot}\0${normPath}\0${p.hidden ? 1 : 0}\0${p.all ? 1 : 0}\0${normLimit}`;
    const existing = this.filesListInFlight.get(key);
    if (existing) return existing;
    const task = this.files(() => listFiles(resolvedRoot, p, opts)).finally(() => {
      if (this.filesListInFlight.get(key) === task) {
        this.filesListInFlight.delete(key);
      }
    });
    this.filesListInFlight.set(key, task);
    return task;
  }

  /** herdr's and Uniflo's versions for host.info (hc's comes with its adapter). Missing programs stay out. */
  private async lookUpTools(): Promise<void> {
    const generation = this.upstreamGeneration;
    // By full path, the way the person's terminal finds them: launchd's PATH has no ~/.cargo/bin (uniflo).
    const bins = await findPrograms(["herdr", "uniflo"]);
    this.toolBins = { ...(bins.get("herdr") ? { herdr: bins.get("herdr") } : {}), ...(bins.get("uniflo") ? { uniflo: bins.get("uniflo") } : {}) };
    this.unifloSupervisor.setBinaryPath(this.toolBins.uniflo);
    const version = async (bin: string | undefined) => {
      if (!bin) return undefined;
      try {
        return (await run(bin, ["--version"], { timeoutMs: TOOL_VERSION_TIMEOUT_MS })).trim().split(/\s+/).pop() || undefined;
      } catch {
        return undefined;
      }
    };
    const [herdr, uniflo, app] = await Promise.all([version(this.toolBins.herdr), version(this.toolBins.uniflo), herdrAppVersion()]);
    if (generation !== this.upstreamGeneration || this.stopped) return;
    this.toolVersions = { ...(herdr ? { herdr } : {}), ...(uniflo ? { uniflo } : {}), ...(app ? { app } : {}) };
    this.note("info", "hostd", `tools: herdr ${herdr ?? "-"} · hc ${this.hc.version ?? "-"} · uniflo ${uniflo ?? "-"} · Herdr app ${app ?? "-"}`, this.toolVersions);
  }

  /** host.info `tools`, and the daemon's state for `herdr-pocket status`. */
  tools(): HostTools {
    return { ...this.toolVersions, ...(this.hc.version ? { hc: this.hc.version } : {}), ...(this.upstream ? { latest: this.upstream } : {}) };
  }

  private shouldAutoUpgrade(id: HostToolId = "hostd"): boolean {
    if (this.stopped || this.opts.readOnly || this.opts.autoUpgrade === false) return false;
    if (id === "hostd" && !this.isManagedInstall()) return false;
    const disabled = /^(0|false|off|no)$/i;
    const env = brandEnv("AUTO_UPGRADE") ?? "";
    if (disabled.test(env) || disabled.test(brandEnv("UPDATE_CHECK") ?? "")) return false;
    this.checkSettings();
    const { config: { update }, problems } = this.settings;
    if (!update.autoCheck || (id !== "hostd" && !update.checkTools) || problems.some((p) => p.level === "error")) return false;
    return this.opts.autoUpgrade === true || /^(1|true|on|yes)$/i.test(env) || update.autoInstall;
  }

  private isManagedInstall(): boolean {
    if (this.opts.isManagedInstall) return this.opts.isManagedInstall();
    try {
      findLayout();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Records a release version announced by the Relay (`welcome.latestRelease` / `serverVersion` or
   * live `release_update`) into `tools.latest.hostd` and triggers a deduplicated managed self-update
   * when co-upgrade is enabled on a non-git-checkout installation.
   */
  recordRelayRelease(rawVersion: string | undefined, opts?: { immediate?: boolean }): void {
    const clean = typeof rawVersion === "string" ? rawVersion.trim().replace(/^v/i, "") : "";
    if (!SEMVER_RE.test(clean)) return;
    const channel = effectiveUpdateChannel(this.settings.config.update.channel, HOSTD_VERSION);
    if (!isReleaseEligibleForChannel(clean, channel)) return;
    const prev = this.upstream?.hostd;
    if (!prev || compareVersions(clean, prev) > 0) {
      this.upstream = { ...(this.upstream ?? {}), hostd: clean };
    }
    const target = this.upstream?.hostd ?? clean;
    if (compareVersions(target, HOSTD_VERSION) <= 0) return;
    if (!this.shouldAutoUpgrade()) return;
    if (!this.isManagedInstall()) return;
    if (!this.opts.isManagedInstall && blocksAutomaticUpgrade(findLayout().root, target)) return;
    if (this.coUpgradedVersions.has(target)) return;
    this.coUpgradedVersions.add(target);
    this.coUpgradeChain = this.coUpgradeChain
      .catch(() => {})
      .then(async () => {
        if (this.stopped) return;
        if (!opts?.immediate) await this.opts.waitForAutoUpgrade?.();
        if (!this.shouldAutoUpgrade()) {
          this.coUpgradedVersions.delete(target);
          return;
        }
        const latestNow = this.upstream?.hostd;
        if (latestNow && compareVersions(latestNow, target) > 0) return;
        await this.toolUpdater.scheduleAutomatic(["hostd"]);
      })
      .catch((err) => {
        this.coUpgradedVersions.delete(target);
        this.note("warn", "update", `managed co-upgrade to v${target} skipped: ${(err as Error)?.message ?? String(err)}`);
      });
  }

  /**
   * Triggers any known pending automatic updates immediately (bypassing fleet jitter) when
   * auto-update is explicitly enabled on this computer.
   */
  private triggerPendingAutoUpdates(): boolean {
    let triggered = false;
    const latestHostd = this.upstream?.hostd;
    if (
      latestHostd &&
      compareVersions(latestHostd, HOSTD_VERSION) > 0 &&
      this.shouldAutoUpgrade("hostd") &&
      this.isManagedInstall() &&
      (this.opts.isManagedInstall || !blocksAutomaticUpgrade(findLayout().root, latestHostd)) &&
      !this.coUpgradedVersions.has(latestHostd)
    ) {
      this.recordRelayRelease(latestHostd, { immediate: true });
      triggered = true;
    }
    if (this.shouldAutoUpgrade("hc")) {
      const tools = this.tools();
      const { staged } = this.toolUpdater.guardState();
      const channel = effectiveUpdateChannel(this.settings.config.update.channel, HOSTD_VERSION);
      const targets = (["hc", "uniflo", "herdr", "app"] as const).filter((id) => {
        const have = tools[id];
        const ready = id === "hc" || id === "uniflo" ? staged[id] : undefined;
        const next = tools.latest?.[id];
        return Boolean(
          have &&
            next &&
            isReleaseEligibleForChannel(next, channel) &&
            compareVersions(next, have) > 0 &&
            (!ready || compareVersions(next, ready) > 0),
        );
      });
      if (targets.length) {
        triggered = true;
        void this.toolUpdater.scheduleAutomatic(targets).catch((err) => {
          this.note("warn", "update", `auto-update catch-up skipped: ${(err as Error)?.message ?? String(err)}`);
        });
      } else if (!process.env.NODE_TEST_CONTEXT && !this.upstream?.checkedAt) {
        void this.checkAndInstallUpstream().catch(() => {});
      }
    }
    return triggered;
  }

  /** A welcome is a read-only refresh. Reconnects during a slow check share the current request. */
  private refreshConnectedTools(): void {
    if (this.connectedToolRefresh || (process.env.NODE_TEST_CONTEXT && !this.opts.reconnectProbe)) return;
    this.connectedToolRefresh = (async () => {
      await this.initialToolLookup;
      if (this.stopped || !this.connected) return;
      const probes = this.opts.reconnectProbe;
      const localOnly = probes?.localOnly || !upstreamCheckEnabled(probes?.env, this.settings.config);
      await this.checkUpstream({ ...probes, localOnly });
    })().catch(() => this.log("component refresh unavailable")).finally(() => { this.connectedToolRefresh = undefined; });
  }

  /** Only the daily scheduler may turn an upstream check into an installation. */
  async checkAndInstallUpstream(): Promise<void> {
    const check = this.checkUpstream();
    const generation = this.upstreamGeneration;
    await check;
    if (generation !== this.upstreamGeneration || !this.shouldAutoUpgrade("hc")) return;
    const tools = this.tools();
    const { staged } = this.toolUpdater.guardState();
    const channel = effectiveUpdateChannel(this.settings.config.update.channel, HOSTD_VERSION);
    const targets = (["hc", "uniflo", "herdr", "app"] as const).filter((id) => {
      const have = tools[id];
      const ready = id === "hc" || id === "uniflo" ? staged[id] : undefined;
      const next = tools.latest?.[id];
      return have && next && isReleaseEligibleForChannel(next, channel) &&
        compareVersions(next, have) > 0 && (!ready || compareVersions(next, ready) > 0);
    });
    if (targets.length) await this.toolUpdater.scheduleAutomatic(targets);
  }

  /**
   * One upstream check (see upstream.ts): the running core's version and generation, the Herdr
   * app's version, then the release server and Uniflo. Logged as one `update` line; the answers
   * go to `<state>/upstream.json`. Report only.
   */
  async checkUpstream(deps?: ToolProbes): Promise<void> {
    const generation = ++this.upstreamGeneration;
    const [hello, app, runtime, disk, herdr] = await Promise.all([
      this.hc.version ? this.hc.hello(undefined, { refreshVersion: false }) : undefined,
      (deps?.appVersion ?? herdrAppVersion)(),
      this.toolVersions.uniflo && this.sources.includes("uniflo") && parseLoopbackUnifloBind(this.uniflo.baseUrl)
        ? this.uniflo.runningVersion() : undefined,
      this.hc.version && (deps?.hcDisk || !process.env.NODE_TEST_CONTEXT) ? (deps?.hcDisk ?? installedCoreVersion)() : undefined,
      this.toolBins.herdr ? run(this.toolBins.herdr, ["--version"], { timeoutMs: TOOL_VERSION_TIMEOUT_MS })
        .then((v) => v.trim().split(/\s+/).pop()).catch(() => undefined) : undefined,
    ]);
    if (generation !== this.upstreamGeneration || this.stopped) return;
    const terminal = herdr && SEMVER_RE.test(herdr) ? herdr : this.toolVersions.herdr;
    const r: UpstreamCheck = deps?.localOnly ? {
      latest: this.upstream ?? {}, level: "debug", ms: 0, answered: 0, asked: 0, message: "refreshed installed versions",
    } : await checkUpstream(
      {
        hc: hello?.version || this.hc.version,
        hcGeneration: hello?.generation,
        app,
        herdr: terminal,
        uniflo: this.toolVersions.uniflo,
        unifloBin: this.toolBins.uniflo,
      },
      this.upstream,
      deps,
    );
    if (generation !== this.upstreamGeneration || this.stopped) return;
    if (terminal) this.toolVersions.herdr = terminal;
    if (hello?.version) {
      this.hc.version = hello.version;
      this.toolUpdater.observeRuntime("hc", hello.version, disk);
    }
    if (app) this.toolVersions.app = app;
    else delete this.toolVersions.app;
    if (runtime && SEMVER_RE.test(runtime)) {
      this.toolUpdater.observeRuntime("uniflo", runtime, r.uniflo?.current);
      this.toolVersions.uniflo = runtime;
    } else if (r.uniflo?.current && !this.toolUpdater.guardState().staged.uniflo) {
      this.toolVersions.uniflo = r.uniflo.current;
    }
    // A relay release can arrive while a slow tool check is still in flight.
    const hostd = pickNewerSemver(this.upstream?.hostd, r.latest.hostd);
    this.upstream = hostd ? { ...r.latest, hostd } : r.latest;
    const { latest, ...have } = this.tools();
    writeUpstreamCache({ latest: latest ?? {}, have }, deps?.cachePath);
    if (this.connected) this.hello();
    this.note(r.level, "update", r.message, { ...r.latest, ms: r.ms, asked: r.asked, answered: r.answered, ...(r.uniflo?.method ? { unifloMethod: r.uniflo.method } : {}), ...(hello?.generation !== undefined ? { hcGeneration: hello.generation } : {}) });
  }

  private async installed(): Promise<string[]> {
    return (await this.launchers).map((l) => l.id);
  }

  private restorePolicy(): RestoreSettingsState {
    return restoreSettings(this.opts.config, this.opts.readOnly);
  }

  private handlers: { [M in RpcMethod]: Handler<M> } = {
    "agents.list": async (p) => {
      this.agents = this.collect();
      const published = this.modelHandoffs.project(this.agents, this.hc.terminals);
      return { agents: p.includeShells === false ? published.filter(a => !a.isShell) : published };
    },
    "terminal.read": async (p) => {
      const a = await this.resolveOrRefreshHc(p.agent);
      const lines = Math.min(Math.max(Number(p.lines ?? 200) || 200, 0), 2000);
      return a.source === "hc" ? this.hc.read(a.localId, lines) : this.herdr.read(a.localId, lines);
    },
    "session.wake": async p => {
      this.writable();
      if (p.reason !== undefined && !["activate", "send", "focus"].includes(p.reason)) throw new RpcFailure("bad_request", "无效的唤醒方式");
      const a = this.resolve(p.agent);
      const info = { agentKey: a.key, ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}) };
      if (!a.dormant && !this.waking.has(a.key)) {
        if (a.isShell || a.exitedToShell || !isKnownAgentHarness(a.harness)) return { ...info, ok: false, status: "noop" };
        return { ...info, ok: true, status: "live" };
      }
      try {
        const { agent } = await this.wakeDormantAgent(a);
        return { ok: true, status: "resumed", agentKey: agent.key, sessionKey: agent.sessionKey };
      } catch {
        return { ...info, ok: false, status: "noop", error: "无法在原终端唤醒会话，请检查终端状态" };
      }
    },
    "terminal.send": async (p, from) => {
      this.writable();
      const initial = await this.resolveOrRefreshHc(p.agent);
      if (typeof p.text !== "string") throw new RpcFailure("bad_request", "text is required");
      if (p.text.length > MAX_TERMINAL_SEND_CHARS) {
        throw new RpcFailure("bad_request", `消息过长（最多 ${MAX_TERMINAL_SEND_CHARS} 字符）`);
      }
      if (p.expectedSessionKey || p.expectedProgramPid !== undefined) {
        const check = checkAgentDeliveryTarget({ deviceId: this.deviceId, sessionKey: p.expectedSessionKey, programPid: p.expectedProgramPid, requireAgent: p.requireAgent }, { deviceId: this.deviceId, sessionKey: initial.sessionKey, programPid: initial.programPid, harness: initial.harness, isShell: initial.isShell, exitedToShell: isExitedToShell(initial) }, { requireOnline: false });
        if (!check.ok) throw new RpcFailure("conflict", check.reason);
      }
      this.sessionRestorer.preferExplicitInput(initial);
      const wake = initial.dormant || this.waking.has(initial.key) ? await this.wakeDormantAgent(initial) : undefined;
      const a = wake?.agent ?? initial;
      if (wake && (p.expectedSessionKey || p.expectedProgramPid !== undefined)) {
        const check = checkAgentDeliveryTarget({ deviceId: this.deviceId, sessionKey: p.expectedSessionKey, programPid: p.expectedProgramPid, requireAgent: p.requireAgent }, { deviceId: this.deviceId, sessionKey: a.sessionKey, programPid: a.programPid, harness: a.harness, isShell: a.isShell, exitedToShell: isExitedToShell(a) }, { requireOnline: false });
        if (!check.ok) throw new RpcFailure("conflict", check.reason);
      }
      // Capture host-authoritative causal watermark strictly BEFORE injecting text into PTY (<0.1ms in-memory).
      // Included for all viewer clients (`from !== "relay"`) and any agent bound to a Uniflo session.
      const hostTs = Date.now();
      const sessionKey = a.sessionKey;
      const watermark = sessionKey ? this.uniflo.getSessionCausalWatermark(sessionKey) : null;
      const includeCausalWatermark = Boolean(sessionKey) || from !== "relay";
      const causalWatermark = includeCausalWatermark
        ? {
            hostTs,
            ...(sessionKey ? { sessionKey } : {}),
            ...(watermark?.baselineEventId ? { baselineEventId: watermark.baselineEventId } : {}),
            ...(typeof watermark?.baselinePos === "number" ? { baselinePos: watermark.baselinePos } : {}),
          }
        : {};
      if (p.requireAgent && (a.isShell || isExitedToShell(a))) {
        this.note("warn", "send.guard", `blocked ChatUI message from executing in shell on ${a.localId}`, {
          agent: a.key,
          harness: a.harness,
        });
        throw new RpcFailure("conflict", "当前会话已退出回终端命令行，已拦截对话消息避免误发到 Shell；请重新启动或恢复会话");
      }
      if (p.requireAgent && a.source === "hc" && !a.sessionKey && (a.turn ?? 0) === 0 && p.enter !== false) {
        const liveSnap = await this.hc.snapshotText(a.localId, 40).catch(() => "");
        const gateInter = liveSnap ? detectScreenInteraction(liveSnap, { harness: a.harness }) : null;
        if (gateInter && (gateInter.kind === "permission" || gateInter.kind === "auth")) {
          const rawSig = this.rawHcSig(a.localId, a);
          this.activeInteractionByAgent.set(a.key, { rawSig, interaction: gateInter });
          this.publishNow();
          this.note("warn", "send.startup_gate", `blocked ChatUI message while ${a.localId} awaits ${gateInter.kind}`, {
            agent: a.key,
            harness: a.harness,
            kind: gateInter.kind,
          });
          throw new RpcFailure("conflict", "终端正等待目录信任或登录确认，请先在卡片或终端中确认后再发送对话消息");
        }
      }
      this.lastSendAtByAgent.set(a.key, hostTs); this.transientAutoResume.noteUserSend(a.key, p.text, hostTs);
      if (p.enter !== false) this.ongoingGoals.observeUserCommand(ongoingGoalIdentity(a, this.hc.terminals.get(a.localId)?.created_ms), p.text, hostTs);
      const status = a.status;
      if (a.source === "hc" && (a.isShell || isExitedToShell(a))) {
        return this.enqueueSerializedTask(a, p.text, async () => {
          const live = this.resolve(a.key);
          if (!live.isShell && !isExitedToShell(live)) throw new RpcFailure("conflict", "shell target changed");
          await this.preTrustShellCommand(live, p.text, p.enter !== false);
          await this.hc.sendShell(a.localId, p.text, p.enter !== false);
          if (p.enter !== false) {
            this.portal.observeSubmittedCommand(a, p.text, "user_send");
            this.bumpForegroundGen(a.key);
          }
          return { ok: true as const, deviceId: this.deviceId, position: 0, agentStatus: status, waiting: false, ...causalWatermark };
        });
      }
      const parsedSlash =
        p.enter !== false && !a.isShell && p.text.trim().startsWith("/")
          ? classifySlashAction(p.text, a.harness, { hasThinkingLevels: false })
          : null;
      // A ChatUI /model argument and a picker selection address the same instance operation.
      // Bare /model, harness-specific flags and pasted multiline prompts retain native semantics.
      if (parsedSlash?.command === "/model" && parsedSlash.hasArgs && !/[\r\n]/.test(p.text)) {
        const modelId = normalizeSwitchHarness(a.harness) === "gemini" ? parsedSlash.args.replace(/^set\s+/i, "") : parsedSlash.args;
        if (!/\s/.test(modelId) && !modelId.startsWith("-")) {
          const choice = normalizeSwitchHarness(a.harness) === "codex" ? parseModelSwitchText(p.text.trim()) : null;
          const result = await this.handlers["agent.setModel"](fromTypedSlash({
            agent: a.key,
            ...(choice?.thinking ? { thinkingLevel: choice.thinking, modelId: choice.model } : { modelId }),
          }), from);
          return { ok: true as const, agentStatus: status, waiting: false, ...causalWatermark, commandCapture: { command: p.text, output: result.note } };
        }
      }
      // EB-16: NEVER run slashCapture while `status === "blocked"` (approval/question prompt)
      // or `status === "working"`, and ALWAYS serialize slash sends through `sendQueues`.
      // An inline quota/rate-limit error (`status === "blocked" && a.errored && !a.interaction`)
      // sits at an idle composer prompt and MUST allow slash recovery commands (`/model`, `/clear`, `/login`).
      const isInteractiveBlocked = status === "blocked" && !(a.errored && !a.interaction);
      const shouldExecuteSlash =
        Boolean(parsedSlash) &&
        parsedSlash!.actionKind !== "prompt_turn" &&
        status !== "working" &&
        !isInteractiveBlocked;
      if (shouldExecuteSlash) {
        return await this.enqueueSerializedTask(a, p.text, async () => {
          const transport = wake
            ? {
                send: () => this.sendAwoken(wake, p.text, true),
                snapshotText: this.hc.snapshotText.bind(this.hc),
                keys: this.hc.keys.bind(this.hc),
                dismissSubscreens: this.hc.dismissSubscreens.bind(this.hc),
              }
            : a.source === "hc"
              ? this.hc
              : {
                  send: (localId: string, text: string, enter = true) => this.herdr.send(localId, text, enter),
                  keys: (localId: string, keys: string[]) => this.herdr.keys(localId, keys),
                };
          const { commandCapture, commandEffect } = await executeSlashCommand(transport, a.localId, a, p.text, {
            keepInteractivePickersOpen: true,
            captureScreen: a.source === "hc",
            prevSessionKey: a.sessionKey,
            clearPrompt: a.source === "hc",
          });
          this.falseWorkingByAgent.delete(a.key);
          const clearedInlineQuota = this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key);
          if (clearedInlineQuota) {
            this.lastSendAtByAgent.set(a.key, Date.now());
            this.scannedIdleSigByAgent.delete(a.key);
          }
          if (commandCapture?.panelState === "interactive_open" || commandEffect?.kind === "interactive_open") {
            this.subscreenByAgent.set(a.key, "viewer");
            this.publish();
          } else if (this.subscreenByAgent.delete(a.key) || clearedInlineQuota) {
            this.publish();
          }
          if (clearedInlineQuota) {
            this.scheduleInteractionRescan();
          }
          if (commandEffect?.kind === "session_cleared") {
            this.handleSessionReset(a, commandEffect.command, commandEffect.boundaryTs);
          } else if (commandEffect?.kind === "session_switched") {
            const rawTerm = a.source === "hc" ? this.hc.terminals.get(a.localId) : undefined;
            const pid = rawTerm?.foreground?.pid ?? a.programPid;
            if (pid) this.sessionHints.invalidatePid(pid);
            this.uniflo.clearNamedNegativeCache();
            this.uniflo.triggerRefreshSoon(true);
            this.scheduleResetRefresh(pid);
          }
          return {
            ok: true as const,
            position: 0,
            agentStatus: status,
            waiting: false,
            ...causalWatermark,
            ...(commandCapture ? { commandCapture } : {}),
            ...(commandEffect ? { commandEffect } : {}),
          };
        });
      }
      if (wake) {
        await this.enqueueSerializedTask(a, p.text, () => this.sendAwoken(wake, p.text, p.enter !== false));
        if (p.enter !== false) {
          this.portal.observeSubmittedCommand(a, p.text, "user_send");
          this.bumpForegroundGen(a.key);
          const clearedInlineQuota = this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key);
          if (clearedInlineQuota) {
            this.lastSendAtByAgent.set(a.key, Date.now());
            this.scannedIdleSigByAgent.delete(a.key);
            this.publish();
            this.scheduleInteractionRescan();
          }
        }
        return { ok: true as const, deviceId: this.deviceId, position: 0, agentStatus: status, waiting: false, ...causalWatermark };
      }
      if (a.source === "hc") this.quietRestoredByAddr.delete(a.localId);
      if (a.isShell || isExitedToShell(a)) {
        await this.preTrustShellCommand(a, p.text, p.enter !== false);
      }
      const delivery = p.delivery === "steer" ? "steer" : "auto";
      const queued = this.enqueueSend(a, p.text, p.enter !== false, delivery, { deviceId: this.deviceId, ...(p.expectedSessionKey ?? a.sessionKey ? { sessionKey: p.expectedSessionKey ?? a.sessionKey } : {}), ...(p.expectedProgramPid ?? a.programPid ? { programPid: p.expectedProgramPid ?? a.programPid } : {}), ...(p.requireAgent || (!a.isShell && !isExitedToShell(a)) ? { requireAgent: true } : {}) });
      if (p.enter !== false) {
        this.portal.observeSubmittedCommand(a, p.text, "user_send");
      }
      // In a turn, the program keeps typed text in its input box until the turn ends;
      // mid-turn steer (`delivery === "steer"`) injects directly and is not registered in `this.waits`.
      const waiting = p.enter !== false && status === "working" && delivery !== "steer";
      if (p.enter !== false) this.bumpForegroundGen(a.key);
      const clearedFalseWorking = p.enter !== false && this.falseWorkingByAgent.delete(a.key);
      const clearedInlineQuota = p.enter !== false && (this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key));
      if (clearedInlineQuota) {
        this.lastSendAtByAgent.set(a.key, Date.now());
        this.scannedIdleSigByAgent.delete(a.key);
      }
      if (waiting) {
        this.waits.add(a.key, queued.id, p.text, hostTs, watermark ?? undefined);
        this.watchWaits();
        this.publish();
      } else if (clearedFalseWorking || clearedInlineQuota) {
        this.publish();
      }
      if (
        p.enter !== false &&
        (this.activeInteractionByAgent.has(a.key) ||
          this.liveQuestionToolByAgent.has(a.key) ||
          clearedInlineQuota)
      ) {
        this.scheduleInteractionRescan();
      }
      return { ok: true as const, deviceId: this.deviceId, queueId: queued.id, position: queued.position, agentStatus: status, waiting, ...causalWatermark };
    },
    "terminal.keys": async (p) => {
      this.writable();
      const a = await this.resolveOrRefreshHc(p.agent);
      if (!Array.isArray(p.keys) || !p.keys.length || p.keys.length > 32 || !p.keys.every((k) => typeof k === "string"))
        throw new RpcFailure("bad_request", "keys must be a non-empty list");
      if (a.source === "hc") {
        this.quietRestoredByAddr.delete(a.localId);
        await this.hc.keys(a.localId, p.keys);
      }
      else await this.herdr.keys(a.localId, p.keys);
      const clearedInlineQuota = this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key);
      if (clearedInlineQuota) {
        this.lastSendAtByAgent.set(a.key, Date.now());
        this.scannedIdleSigByAgent.delete(a.key);
        this.publish();
      }
      if (
        this.activeInteractionByAgent.has(a.key) ||
        this.liveQuestionToolByAgent.has(a.key) ||
        clearedInlineQuota
      ) {
        this.scheduleInteractionRescan();
      }
      return { ok: true as const };
    },
    "terminal.input": async (p) => {
      const t0 = Date.now();
      this.writable();
      const a = await this.resolveOrRefreshHc(p.agent);
      if (typeof p.data !== "string" || !p.data || p.data.length > MAX_TERMINAL_INPUT_BYTES) {
        throw new RpcFailure("bad_request", "data is required");
      }
      if (a.source === "hc") this.quietRestoredByAddr.delete(a.localId);
      const inputId = typeof p.inputId === "string" && p.inputId ? p.inputId : "";
      const inflightKey = inputId ? `${a.key}\0${inputId}` : "";
      if (inputId) {
        if (this.recentTerminalInputIds.get(a.key)?.has(inputId)) {
          return { ok: true as const };
        }
        const existing = this.inflightTerminalInputIds.get(inflightKey);
        if (existing) {
          return await existing;
        }
      }
      const deliver = async (): Promise<{ ok: true }> => {
        if (a.source === "hc" || (a.source === "herdr" && this.hc.terminals.has(a.localId))) {
          const ptyStart = Date.now();
          await this.hc.input(a.localId, p.data, Boolean(p.auto));
          const ptyMs = Date.now() - ptyStart;
          const totalMs = Date.now() - t0;
          if (totalMs >= SLOW_TERMINAL_INPUT_WARN_MS) {
            this.note("warn", "perf.input", `slow terminal.input ${a.localId} (${totalMs}ms)`, {
              agent: a.localId,
              bytes: p.data.length,
              auto: Boolean(p.auto),
              ptyMs,
              totalMs,
            });
          }
          if (!p.auto) {
            this.portal.observeTerminalInput(a, p.data); this.transientAutoResume.noteUserSend(a.key, p.data);
            const clearedInlineQuota = /[\r\n\x03]/.test(p.data) && (this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key));
            if (clearedInlineQuota) {
              this.lastSendAtByAgent.set(a.key, Date.now());
              this.scannedIdleSigByAgent.delete(a.key);
              this.publish();
            }
            if (
              this.activeInteractionByAgent.has(a.key) ||
              this.liveQuestionToolByAgent.has(a.key) ||
              this.inlineQuotaErrorByAgent.has(a.key) ||
              clearedInlineQuota
            ) {
              this.scheduleInteractionRescan();
            }
          }
          if (inputId) this.recordRecentTerminalInputId(a.key, inputId);
          return { ok: true as const };
        }
        if (a.source === "herdr" && (p.data === "\x1b[13;2u" || p.data === "\x1b[27;2;13~" || p.data === "\x1b\r")) {
          await this.herdr.keys(a.localId, ["shift+enter"]);
          if (inputId) this.recordRecentTerminalInputId(a.key, inputId);
          return { ok: true as const };
        }
        throw new RpcFailure("unsupported", "这个 agent 不是桌面 herdr 开的，只能用输入框发送");
      };

      let runPromise: Promise<{ ok: true }> | undefined;
      runPromise = (async (): Promise<{ ok: true }> => {
        try {
          // Fast path: when no serialized task (e.g. `/model` switch, slash capture, rewind) is active on this agent,
          // write directly with zero queue overhead; otherwise queue behind it so keystrokes never corrupt CLI commands.
          if ((this.sendQueues.get(a.key)?.length ?? 0) > 0) {
            return await this.enqueueSerializedTask(a, "terminal.input", deliver);
          }
          return await deliver();
        } finally {
          if (inflightKey && this.inflightTerminalInputIds.get(inflightKey) === runPromise) {
            this.inflightTerminalInputIds.delete(inflightKey);
          }
        }
      })();
      if (inflightKey) {
        this.inflightTerminalInputIds.set(inflightKey, runPromise);
      }
      return await runPromise;
    },
    "terminal.resize": async (p, from) => {
      this.writable();
      const a = await this.resolveOrRefreshHc(p.agent);
      const cols = Number(p.cols);
      const rows = Number(p.rows);
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 10 || cols > 500 || rows < 2 || rows > 200) {
        throw new RpcFailure("bad_request", "cols and rows must be valid terminal dimensions");
      }
      const hasSeq = typeof p.resizeSeq === "number" && Number.isFinite(p.resizeSeq);
      const callerKey = resolveTerminalResizeCallerKey(from, p);
      let byCaller: Map<string, { mountGen: number; seq: number }> | undefined;
      let myGen = 0;
      let mySeq = 0;
      let rollbackState: { mountGen: number; seq: number } | undefined;
      if (hasSeq) {
        mySeq = p.resizeSeq!;
        if (mySeq < 0) {
          return { ok: true as const };
        }
        byCaller = this.lastTerminalResizeSeq.get(a.key);
        if (!byCaller) {
          if (this.lastTerminalResizeSeq.size >= MAX_RESIZE_TRACKED_AGENTS) {
            const oldestAgent = this.lastTerminalResizeSeq.keys().next().value;
            if (oldestAgent !== undefined) this.lastTerminalResizeSeq.delete(oldestAgent);
          }
          byCaller = new Map();
          this.lastTerminalResizeSeq.set(a.key, byCaller);
        } else {
          // Refresh agent insertion order for LRU eviction under MAX_RESIZE_TRACKED_AGENTS.
          this.lastTerminalResizeSeq.delete(a.key);
          this.lastTerminalResizeSeq.set(a.key, byCaller);
        }
        const cur = byCaller.get(callerKey);
        const isFreshMount =
          cur !== undefined &&
          cur.seq >= INITIAL_TERMINAL_RESIZE_SEQ &&
          mySeq === INITIAL_TERMINAL_RESIZE_SEQ;
        if (cur !== undefined && !isFreshMount && mySeq <= cur.seq) {
          return { ok: true as const };
        }
        if (isFreshMount) {
          myGen = cur.mountGen + 1;
          rollbackState = undefined;
        } else if (cur !== undefined) {
          myGen = cur.mountGen;
          rollbackState = { ...cur };
        } else {
          myGen = 1;
          rollbackState = undefined;
        }
        if (byCaller.has(callerKey)) {
          byCaller.delete(callerKey);
        } else if (byCaller.size >= MAX_RESIZE_CALLERS_PER_AGENT) {
          const oldestCaller = byCaller.keys().next().value;
          if (oldestCaller !== undefined) byCaller.delete(oldestCaller);
        }
        byCaller.set(callerKey, { mountGen: myGen, seq: mySeq });
      }
      if (a.source === "hc" || (a.source === "herdr" && this.hc.terminals.has(a.localId))) {
        const display = p.display && typeof p.display === "object" ? p.display : undefined;
        const prevChain = this.resizeChains.get(a.key) ?? Promise.resolve();
        let releaseChain!: () => void;
        const myChain = new Promise<void>((resolve) => {
          releaseChain = resolve;
        });
        this.resizeChains.set(a.key, myChain);
        try {
          await prevChain;
          if (hasSeq && byCaller) {
            const latest = byCaller.get(callerKey);
            if (latest && (latest.mountGen !== myGen || latest.seq !== mySeq)) {
              return { ok: true as const };
            }
          }
          await this.hc.resize(a.localId, Math.round(cols), Math.round(rows), display);
        } catch (err) {
          if (hasSeq && byCaller) {
            const latest = byCaller.get(callerKey);
            if (latest && latest.mountGen === myGen && latest.seq === mySeq) {
              if (rollbackState !== undefined) {
                byCaller.set(callerKey, rollbackState);
              } else {
                byCaller.delete(callerKey);
                if (byCaller.size === 0) this.lastTerminalResizeSeq.delete(a.key);
              }
            }
          }
          throw err;
        } finally {
          releaseChain();
          if (this.resizeChains.get(a.key) === myChain) {
            this.resizeChains.delete(a.key);
          }
        }
      }
      return { ok: true as const };
    },
    "terminal.put": async (p) => {
      this.writable();
      const startedAt = Date.now();
      const a = this.resolve(p.agent);
      let files: CheckedFile[];
      try {
        files = checkFiles(p.files);
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
      const totalBytes = files.reduce((sum, f) => sum + f.bytes.length, 0);
      try {
        // hc keeps its own copy beside the terminal (up to HC_PUT_MAX_BYTES); larger files or size-limit rejections fall back to filesDir.
        let paths: string[];
        let fallbackReason: string | undefined;
        if (a.source === "hc") {
          const allFitHc = files.every((f) => f.bytes.length <= HC_PUT_MAX_BYTES);
          if (allFitHc) {
            try {
              paths = await putThrough(files, (file) => this.hc.put(a.localId, file));
            } catch (e) {
              if (!isHcPutSizeLimitError(e)) throw e;
              fallbackReason = "hc_put_size_limit";
              paths = await putLocal(files, a.localId, this.filesDir);
            }
          } else {
            fallbackReason = "exceeds_hc_8mb_limit";
            paths = await putLocal(files, a.localId, this.filesDir);
          }
        } else {
          paths = await putLocal(files, a.localId, this.filesDir);
        }
        const meta = {
          transport: "rpc-base64",
          via: a.source === "hc" && !fallbackReason ? "hc" : "local-files-dir",
          files: files.length,
          bytes: totalBytes,
          ms: Date.now() - startedAt,
          ...(fallbackReason ? { fallbackReason } : {}),
        };
        this.note("info", "files", "files.put.done", meta);
        return { paths };
      } catch (e) {
        const msg = (e as Error).message;
        const meta = {
          transport: "rpc-base64",
          files: files.length,
          bytes: totalBytes,
          ms: Date.now() - startedAt,
          error: msg,
        };
        this.note("warn", "files", "files.put.error", meta);
        if (/unrecognized subcommand|unknown command/i.test(msg)) throw new RpcFailure("unsupported", "这台电脑的 herdr 太旧，还不能收图片（没有 hc put），更新 herdr 后再试");
        throw new RpcFailure("internal", `图片没能放到这台电脑上：${msg}`);
      }
    },
    "terminal.putBegin": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      if (a.source === "uniflo") throw new RpcFailure("unsupported", "只读会话不支持上传文件");
      try {
        const started = await this.chunkedPut.begin({
          agentKey: a.key,
          source: a.source,
          localId: a.localId,
          name: p.name,
          mime: p.mime,
          totalBytes: p.totalBytes,
        });
        return {
          uploadId: started.uploadId,
          chunkBytes: started.chunkBytes,
          ...(this.direct.port ? { directToken: started.directToken } : {}),
        };
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
    },
    "terminal.putChunk": async (p) => {
      this.writable();
      try {
        return await this.chunkedPut.writeChunk(p.uploadId, p.index, p.data);
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
    },
    "terminal.putFinish": async (p) => {
      this.writable();
      try {
        return await this.chunkedPut.finish(p.uploadId);
      } catch (e) {
        const msg = (e as Error).message;
        if (/unrecognized subcommand|unknown command/i.test(msg)) {
          throw new RpcFailure("unsupported", "这台电脑的 herdr 太旧，还不能收大文件（没有 hc put），更新 herdr 后再试");
        }
        throw new RpcFailure("internal", `文件没能放到这台电脑上：${msg}`);
      }
    },
    "terminal.putAbort": async (p) => {
      return await this.chunkedPut.abort(p.uploadId);
    },
    "session.events": p => this.sessionReads.events(p),
    "direct.offer": async (_p, from) => {
      if (!this.direct.port) throw new RpcFailure("unsupported", "这台电脑没有开直连");
      return this.direct.offer(from);
    },
    "direct.udp_punch": async (p, from) => {
      if (!this.direct.port) throw new RpcFailure("unsupported", "这台电脑没有开直连");
      try { return await this.directP2p.handleUdpPunch(from, p); } catch (e) { throw new RpcFailure("bad_request", (e as Error).message); }
    },
    "webrtc.offer": async (p, from) => {
      if (this.opts.config.direct === false || brandEnv("DIRECT") === "0") {
        throw new RpcFailure("unsupported", "这台电脑没有开直连");
      }
      return await this.webrtc.acceptOffer(from, p);
    },
    "session.children": async (p) => {
      const target = await this.sessionTarget(p.agent, p.sub);
      if (!target) return { sessions: [] };
      return readSessionChildrenWithFallback({
        cacheKey: JSON.stringify([target.owner, p.sub ?? "", target.key]),
        revision: `${target.owner}:${this.uniflo.childrenRevision(target.key)}`,
        ttlMs: this.uniflo.live ? 30_000 : SESSION_CHILDREN_READ_TTL_MS,
        staleFallbackMs: SESSION_CHILDREN_STALE_FALLBACK_MS, staleWhileRevalidateMs: SESSION_CHILDREN_STALE_FALLBACK_MS, swrWaitMs: this.loadCtrl.pressure === "normal" ? HOST_SWR_REVISION_WAIT_MS : 0,
        sessionKey: target.key,
        cache: this.childrenReads,
        load: () => this.uniflo.children(target.key),
        allow: (s) => this.uniflo.allowsListedChild(target.key, s),
        verifyOwner: () => requireSessionOwner(target, this.resolve(p.agent)),
      });
    },
    "spaces.list": async () => {
      void this.launchers; // Discover in parallel without blocking space reads.
      let spaces: Awaited<ReturnType<HerdrApp["spaces"]>> = [];
      let reason: string | undefined;
      let standalone = false;
      if (this.opts.readOnly) reason = "这台电脑开了只读模式";
      else if (!this.sources.includes("hc")) reason = "这台电脑没有装桌面 herdr";
      else if (this.hc.terminals.size === 0) await this.hc.list().catch(() => undefined);
      const needsHerdrWsRefresh =
        this.sources.includes("herdr") &&
        (this.herdr.workspaces.length === 0 || Date.now() - this.lastHerdrWorkspacesAt >= HERDR_WORKSPACES_REFRESH_TTL_MS);
      const herdrWsPromise = needsHerdrWsRefresh
        ? this.herdr
            .refreshWorkspaces()
            .then((ws) => {
              this.lastHerdrWorkspacesAt = Date.now();
              return ws;
            })
            .catch(() => [])
        : this.sources.includes("herdr")
          ? Promise.resolve(this.herdr.workspaces)
          : null;
      try {
        spaces = await this.appSpacesReads.get(this.appSpacesKey(), () => this.app.spaces(this.hc.terminals, (fn) => sharedHeavyProbeGate.run(fn, "high")));
      } catch (e) {
        // Without the desktop app (Windows, servers) or when its window is closed, hc still runs terminals.
        if (e instanceof NoDesktopApp) {
          standalone = true;
        } else {
          spaces = this.app.spacesFromDocs(this.hc.terminals);
          if (spaces.length === 0) {
            const grouped = new Map<string, { id: string; name: string; folder?: string; tabs: Set<string>; terminals: number }>();
            for (const [addr, t] of this.hc.terminals.entries()) {
              const sid = t.labels?.["herdr.space"]?.trim() || "";
              const whereName = t.labels?.where?.split(" / ")[0]?.trim() || "";
              const sname = (sid ? this.names?.spaces.get(sid) : undefined) || whereName || "";
              const key = sid || sname;
              if (!key) continue;
              const existing = grouped.get(key);
              const rec =
                existing ??
                (() => {
                  const created = {
                    id: sid || sname,
                    name: sname || sid,
                    folder: t.cwd ?? undefined,
                    tabs: new Set<string>(),
                    terminals: 0,
                  };
                  grouped.set(key, created);
                  return created;
                })();
              if (!rec.folder && t.cwd) rec.folder = t.cwd;
              rec.tabs.add(t.labels?.["herdr.tab"]?.trim() || addr);
              rec.terminals += 1;
            }
            spaces = [...grouped.values()].map((g) => ({
              id: g.id,
              name: g.name,
              ...(g.folder ? { folder: g.folder } : {}),
              tabs: g.tabs.size,
              terminals: g.terminals,
            }));
          }
          if (!isHerdrWindowClosedError(e) && !spaces.length) {
            standalone = true;
          }
        }
      }
      if (herdrWsPromise) {
        if (spaces.length === 0 && this.herdr.workspaces.length === 0) await raceSwrWithFallback(() => herdrWsPromise, HERDR_WORKSPACES_SWR_BUDGET_MS, () => this.herdr.workspaces);
        else void herdrWsPromise;
        const tildeWsIds = new Set(
          this.herdr.workspaces
            .filter((ws) => (ws.label || "").trim() === "~" || (ws.label || "").trim().toLowerCase() === "home")
            .map((ws) => ws.id),
        );
        const herdrCounts = new Map<string, number>();
        for (const a of this.herdr.agents) {
          if (this.herdr.isMirroredCoreAgent(a)) {
            const coreAddr = this.herdr.mirroredCoreAddrOf(a);
            if (!coreAddr || this.hc.terminals.has(coreAddr)) continue;
          }
          if (!a.workspace_id) continue;
          // Bare idle shells auto-spawned in `herdr` TUI's built-in `~` workspace must never resurrect `~`.
          const isAiAgent = Boolean(a.agent || a.display_agent);
          if (tildeWsIds.has(a.workspace_id) && !isAiAgent) continue;
          herdrCounts.set(a.workspace_id, (herdrCounts.get(a.workspace_id) ?? 0) + 1);
        }
        // Read-only merge: keep `herdr-core` as the single authoritative space store when core spaces exist,
        // while pure `herdr` TUI users (`spaces.length === 0`) still see all their named TUI workspaces cleanly.
        spaces = mergeHerdrWorkspacesIntoSpaces(spaces, this.herdr.workspaces, herdrCounts, {
          onlyWithAgents: spaces.length > 0,
        });
      }
      // Hide empty or bare-shell-only ghost `~` placeholder spaces when other real spaces exist.
      if (spaces.length > 1) {
        const hasRealAiInTilde = this.agents.some((a) => !a.isShell && a.where?.split(" / ")[0]?.trim() === "~");
        spaces = spaces.filter((s) => {
          if (s.name.trim() !== "~") return true;
          if (hasRealAiInTilde) return true;
          if (this.dismissedDefaultHomeSpace) return false;
          return !(s.tabs === 0 && s.terminals === 0);
        });
      }
      for (const s of spaces) {
        if (s.folder) {
          if (this.spaceFolders.size >= MAX_SPACE_FOLDERS_CACHE && !this.spaceFolders.has(s.id)) {
            const oldest = this.spaceFolders.keys().next().value;
            if (oldest !== undefined) this.spaceFolders.delete(oldest);
          }
          this.spaceFolders.set(s.id, s.folder);
        }
      }
      // Let already-queued probe callbacks publish their snapshot, even on synchronous fallback.
      // Never await the probe itself: discovery may still be pending.
      await Promise.resolve();
      return {
        spaces,
        launchers: this.launcherSnapshot,
        folders: this.suggestFolders(spaces.map((x) => x.folder)),
        canCreate: !reason,
        reason,
        typesTask: true,
        ...(standalone ? { standalone } : {}),
      };
    },
    "spaces.sync": async (p) => {
      this.writable();
      const herdrAvailable = this.sources.includes("herdr") || (await this.herdr.available());
      const hasCore = this.sources.includes("hc");
      const syncAgents = p?.mode === "spaces_only" ? false : p?.syncAgents !== false;
      const syncRes = await syncSpacesBidirectional({
        core: hasCore ? this.hc : null,
        herdr: herdrAvailable ? this.herdr : null,
        herdrAvailable,
        mirrorToHerdr: true,
      });
      this.appSpacesReads.clear();
      let syncedAgentsToHerdr = 0;
      let migratedAgents = 0;
      if (hasCore && herdrAvailable && syncAgents) {
        await Promise.all([
          this.hc.list().catch(() => undefined),
          this.refreshNames().catch(() => undefined),
          this.herdr.refreshNow().catch(() => undefined),
        ]);
        this.agents = this.collect();

        // Step 2a (Core -> Herdr): live-mirror non-shell `hc` agents into `herdr` TUI tabs via `hc attach` (zero duplicate processes).
        const nativeHerdrSessionKeys = new Set(
          this.agents.filter((a) => a.source === "herdr" && a.sessionKey).map((a) => a.sessionKey!),
        );
        const mirrorRes = await syncCoreAgentsToHerdr({
          agents: this.agents.filter((a) => a.source === "hc" && !a.isShell),
          herdrWorkspaces: this.herdr.workspaces,
          herdr: this.herdr,
          hcBin: defaultHcBin(),
          herdrSpace: p?.herdrSpace,
          herdrSessionKeys: nativeHerdrSessionKeys,
        }).catch(() => ({ syncedAgentsToHerdr: 0, updatedMirrors: 0 }));
        syncedAgentsToHerdr = mirrorRes.syncedAgentsToHerdr;

        // Step 2b (Herdr -> Core): resume native `herdr` agents (never mirrored core panes!) into `herdr-core` via Uniflo.
        const shouldResumeToCore = p?.mode === "migrate" || (syncAgents && p?.mode !== "spaces_only");
        if (shouldResumeToCore && this.sources.includes("uniflo")) {
          const openSessionKeys = new Set(this.agents.filter((a) => a.source === "hc" && a.sessionKey).map((a) => a.sessionKey!));
          const installedIds = await this.installed();
          const coreSpaces = await this.app.spaces(this.hc.terminals).catch(() => this.app.spacesFromDocs(this.hc.terminals));
          for (const a of this.agents) {
            if (a.source !== "herdr" || !a.sessionKey || openSessionKeys.has(a.sessionKey)) continue;
            const rawHerdr = this.herdr.find(a.localId);
            if (rawHerdr && this.herdr.isMirroredCoreAgent(rawHerdr)) continue;
            const wsName = a.where?.split(" / ")[0]?.trim() || "";
            if (p?.herdrSpace && wsName && wsName.toLowerCase() !== p.herdrSpace.trim().toLowerCase()) continue;
            try {
              const r = await this.uniflo.resume(a.sessionKey);
              if (!r.supported) continue;
              const argv = resumeArgv(r.argv, installedIds);
              const folder = r.cwd ? checkFolder(r.cwd) : a.cwd ? checkFolder(a.cwd) : undefined;
              const matchedSpace = coreSpaces.find(
                (s) =>
                  (wsName && s.name.trim().toLowerCase() === wsName.toLowerCase()) ||
                  (folder && s.folder && s.folder.replace(/[\\/]+$/, "").toLowerCase() === (shortHome(folder) ?? folder).replace(/[\\/]+$/, "").toLowerCase()),
              );
              await this.newTerminal(
                generation => this.app.open({ space: matchedSpace?.id, folder, argv, generation }),
                withProgramPath(argv),
                folder,
                { space: matchedSpace?.id, spaceName: matchedSpace?.name ?? (wsName || undefined) },
              );
              openSessionKeys.add(a.sessionKey);
              migratedAgents += 1;
            } catch {
              // Best effort per agent; never abort the whole sync.
            }
          }
        }
      }
      await Promise.all([
        this.hc.list().catch(() => undefined),
        this.refreshNames().catch(() => undefined),
        ...(herdrAvailable ? [this.herdr.refreshNow().catch(() => undefined)] : []),
      ]);
      this.publishNow();
      const listed = await this.handlers["spaces.list"]({}, "local");
      return {
        syncedToCore: syncRes.syncedToCore,
        syncedToHerdr: syncRes.syncedToHerdr,
        syncedAgentsToHerdr,
        migratedAgents,
        herdrAvailable: syncRes.herdrAvailable,
        spaces: listed.spaces,
      };
    },
    "workspace.projectStatus": (p, from) => this.projectHandoff.status(p, from),
    "workspace.projectHandoff": (p, from) => this.projectHandoff.run(p, from),
    "workspace.discoverImportable": (p, from) => this.workspaceImports.discover(p, from),
    "workspace.importSpaces": (p, from) => this.workspaceImports.commit(p, from),
    "workspace.undoImport": (p, from) => this.workspaceImports.undo(p, from),
    "workspace.preTrust": async (p) => {
      this.writable();
      const rawFolder = typeof p.folder === "string" ? p.folder.trim() : "";
      const rawLauncher = typeof p.launcher === "string" ? p.launcher.trim() : "";
      if (rawFolder && rawLauncher) {
        try {
          const checked = checkFolder(rawFolder);
          await ensureWorkspaceTrustForCommand(checked, [rawLauncher], process.env, rawLauncher);
        } catch {
          // Best-effort pre-trust: never fail terminal creation when CLI uses its own interactive prompt.
        }
      }
      return { ok: true as const };
    },
    "agent.create": async (p) => {
      this.writable();
      if (!this.sources.includes("hc")) throw new RpcFailure("unsupported", "这台电脑没有装桌面 herdr");
      this.assertPtyCapacity();
      const launcher = typeof p.launcher === "string" ? (await this.launchers).find((l) => l.id === p.launcher) : undefined;
      if (!launcher) throw new RpcFailure("bad_request", "这台电脑上没有这个程序");
      const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
      let folder: string | undefined;
      try {
        folder = p.folder === undefined || p.folder === "" ? undefined : checkFolder(p.folder);
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
      if (!p.space && !folder) folder = checkFolder("~");
      else if (p.space && !folder) {
        let spaceFolder = this.spaceFolders.get(p.space);
        if (!spaceFolder) {
          // Fast path (<1ms): read cached docs/terminals before spawning `herdr-app ls` (which can stall 1.2s+).
          const docSpaces = this.app.spacesFromDocs(this.hc.terminals);
          for (const s of docSpaces) {
            if (s.folder) this.spaceFolders.set(s.id, s.folder);
          }
          spaceFolder = this.spaceFolders.get(p.space);
        }
        if (!spaceFolder) {
          const list = await this.app.spaces(this.hc.terminals).catch(() => this.app.spacesFromDocs(this.hc.terminals));
          for (const s of list) {
            if (s.folder) this.spaceFolders.set(s.id, s.folder);
          }
          spaceFolder = this.spaceFolders.get(p.space);
        }
        if (spaceFolder) {
          try {
            folder = checkFolder(spaceFolder);
          } catch {
            /* ignore if directory no longer exists */
          }
        }
      }
      let modelPlan: ReturnType<typeof resolveLauncherModelSelection>;
      let launchArgv: string[];
      try {
        modelPlan = resolveLauncherModelSelection({
          launcherId: launcher.id,
          rawModel: p.model,
          rawEffort: p.effort,
        });
        launchArgv = launcherArgv(launcher.id, {
          model: modelPlan.argvModel,
          effort: modelPlan.argvEffort,
        });
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
      const worktreeBranch = str(p.worktreeBranch, 120);
      if (worktreeBranch) {
        if (p.space) throw new RpcFailure("bad_request", "在已有空间里不能再创建独立 Git Worktree");
        if (!folder) throw new RpcFailure("bad_request", "创建 Git Worktree 需要先指定仓库目录");
        try {
          folder = await createWorktreeFolder(folder, worktreeBranch);
        } catch (e) {
          throw new RpcFailure("bad_request", (e as Error).message);
        }
      }
      const task = str(p.task, 20_000);
      const hasModelRequest = Boolean(modelPlan.requestedModel || modelPlan.requestedEffort);
      const modelTelemetry = (
        applied?: "argv" | "switched" | "unsupported" | "failed",
        note?: string,
        resolvedModelOverride?: string,
        resolvedEffortOverride?: string,
      ) => {
        if (!hasModelRequest) return {};
        const rm = resolvedModelOverride ?? modelPlan.resolvedModel;
        const re = resolvedEffortOverride ?? modelPlan.resolvedEffort;
        const app = applied ?? modelPlan.modelApplied;
        const mn = note ?? modelPlan.modelNote;
        return {
          ...(modelPlan.requestedModel ? { requestedModel: modelPlan.requestedModel } : {}),
          ...(rm ? { resolvedModel: rm } : {}),
          ...(modelPlan.requestedEffort ? { requestedEffort: modelPlan.requestedEffort } : {}),
          ...(re ? { resolvedEffort: re } : {}),
          ...(app ? { modelApplied: app } : {}),
          ...(mn ? { modelNote: mn } : {}),
        };
      };

      const receipt: { terminal?: HcTerminal } = {};
      const spawnStartedAt = Date.now();
      const passTaskAtLaunch = launcher.takesTask && !modelPlan.needsPostStartSwitch;
      const r = await this.newTerminal(
        generation =>
          this.app.create({
            generation,
            space: str(p.space, 100),
            spaceName: str(p.spaceName, 60),
            tabName: str(p.tabName, 60),
            folder,
            launcher: launcher.id,
            // Only programs that take it on their command line (and don't need a post-start model switch) get it at start.
            task: passTaskAtLaunch ? task : undefined,
            model: modelPlan.argvModel,
            effort: modelPlan.argvEffort,
          }),
        launchArgv,
        folder,
        {
          space: str(p.space, 100),
          spaceName: str(p.spaceName, 60),
          tabName: str(p.tabName, 60),
        },
        receipt,
      );
      const hostSpawnMs = Math.max(0, Date.now() - spawnStartedAt);
      this.appSpacesReads.clear();
      const made = {
        agent: agentKey(this.deviceId, "hc", r.terminal),
        space: r.space,
        ...(r.tab ? { tab: r.tab } : {}),
        terminal: r.terminal,
        ...(folder ? { folder: shortHome(folder) ?? folder } : {}),
        ...(p.includeTiming === true ? { hostSpawnMs } : {}),
      };
      // Capture real observed terminal BEFORE optimistic stub registration so Windows owner/child polling never mistakes the pid=0 stub for a launched child.
      const observedBeforeStub = receipt.terminal ?? this.hc.terminals.get(r.terminal);
      // Register & publish synchronously BEFORE `agent.create` returns so immediate client follow-ups never hit `not_found`.
      const createdTerm = buildCreatedHcTerminal({
        address: r.terminal, receiptTerminal: receipt.terminal, argv: launchArgv, cwd: folder,
        space: r.space, spaceName: str(p.spaceName, 60) || (r.space ? this.names?.spaces.get(r.space) : undefined),
        tab: r.tab, tabName: str(p.tabName, 60), launcherId: launcher.id, createdMs: spawnStartedAt,
      });
      if (typeof this.hc.registerCreatedTerminal === "function") this.hc.registerCreatedTerminal(createdTerm);
      else registerCreatedHcTerminal(this.hc.terminals, new Map(), createdTerm);
      this.publishNow();
      const refreshPostCreate = () => this.postCreateRefresher.trigger();
      if (modelPlan.needsPostStartSwitch) {
        const initial = observedBeforeStub;
        await refreshPostCreate();
        let firstPoll = true;
        let postApplied: "switched" | "unsupported" | "failed" | undefined;
        let postNote: string | undefined;
        let modelOutcome: ModelSwitchOutcome | undefined;
        let switchedModel: string | undefined;
        let switchedEffort: string | undefined;
        const typed = await typeFirstTask(
          task ?? "__pocket_post_start_model_switch__",
          {
            initial,
            launcher: launcher.id,
            terminal: async () => {
              const cached = this.hc.terminals.get(r.terminal);
              const refresh = !cached || !cached.pid || (!firstPoll && waitingForAgent(cached));
              firstPoll = false;
              if (refresh) await this.hc.list().catch(() => undefined);
              return this.hc.terminals.get(r.terminal);
            },
            screen: async () => (await this.hc.read(r.terminal, 0)).text,
            type: async (_text, target) => {
              const createdAgent: Agent =
                this.agents.find((a) => a.localId === r.terminal) ?? {
                  key: made.agent,
                  deviceId: this.deviceId,
                  source: "hc",
                  localId: r.terminal,
                  harness: launcher.id,
                  status: "idle",
                  isShell: false,
                  updatedAt: Date.now(),
                  ...(modelPlan.argvModel ? { model: modelPlan.argvModel } : {}),
                };
              try {
                const assertForeground = () => {
                  const fg = this.hc.terminals.get(r.terminal)?.foreground;
                  if (!fg || fg.pid !== target?.foreground?.pid) throw new Error("会话已更换");
                };
                const request = { modelId: modelPlan.postStartModel, thinkingLevel: modelPlan.postStartEffort };
                const switched = await verifyPtyModelSwitch(createdAgent, request, { hc: this.hc, herdr: this.herdr, assertForeground });
                modelOutcome = switched.outcome;
                // The command-only launcher has no model readback. Keep its legacy dispatch
                // contract but expose lack of verification separately from task delivery.
                const legacy = launcher.id === "amp" && modelOutcome?.status === "dispatched_unconfirmed";
                if (modelOutcome?.status !== "confirmed" && !legacy) throw new Error(modelOutcome?.reason || "终端尚未确认切换，未发送首条任务");
                postApplied = "switched";
                switchedModel = modelOutcome?.appliedModel;
                switchedEffort = modelOutcome?.appliedEffort;
                if (legacy) postNote = "命令已提交，终端未确认模型";
              } catch (err) {
                const msg = (err as Error).message || "启动后自动切换模型失败";
                postApplied = /不支持|未声明|不能通过/.test(msg) ? "unsupported" : "failed";
                postNote = msg;
                return;
              }
              if (task) {
                checkModelComposer(await this.hc.snapshotText(r.terminal, 0), launcher.id);
                await this.hc.send(r.terminal, task, true, { harness: launcher.id }, target);
              }
            },
            now: () => Date.now(),
            sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
          },
          this.firstTaskOptions,
        );
        if (!postApplied) {
          postApplied = "failed";
          postNote = typed.ok ? "启动后未能完成模型切换" : typed.reason;
        }
        const telemetry = { ...modelTelemetry(postApplied, postNote, switchedModel, switchedEffort), modelOutcome: modelOutcome ?? { status: "failed" as const, ok: false, reason: postNote } };
        if (task && postApplied !== "switched") return { ...made, ...telemetry, task: "failed" as const, taskNote: postNote };
        if (!task) {
          return { ...made, ...telemetry };
        }
        this.note(typed.ok ? "info" : "warn", "create", typed.ok ? `first task typed into ${launcher.id} ${r.terminal} after ${typed.waitedMs}ms (${typed.how})` : `first task for ${launcher.id} ${r.terminal} not typed after ${typed.waitedMs}ms: ${typed.reason}`, {
          task: clipChars(task, 200),
          ...telemetry,
        });
        return typed.ok
          ? { ...made, task: "typed" as const, ...telemetry }
          : { ...made, task: "failed" as const, taskNote: typed.reason, ...telemetry };
      }
      const telemetry = modelTelemetry();
      if (!task) {
        void refreshPostCreate();
        return { ...made, ...telemetry };
      }
      // `hc run` starts the bare program: the task is typed in like for any other.
      if (launcher.takesTask && !r.direct) {
        void refreshPostCreate();
        return { ...made, task: "started" as const, ...telemetry };
      }
      if (launcher.id === "shell") {
        void refreshPostCreate();
        return { ...made, task: "failed" as const, taskNote: "终端不接任务", ...telemetry };
      }
      const initial = observedBeforeStub;
      await refreshPostCreate();
      let firstPoll = true;
      const typed = await typeFirstTask(
        task,
        {
          initial,
          launcher: launcher.id,
          terminal: async () => {
            // Bind the first list before polling for a child. A .cmd shim
            // starting node need not produce any subscription event.
            const cached = this.hc.terminals.get(r.terminal);
            const refresh = !cached || !cached.pid || (!firstPoll && waitingForAgent(cached));
            firstPoll = false;
            if (refresh) await this.hc.list().catch(() => undefined);
            return this.hc.terminals.get(r.terminal);
          },
          screen: async () => (await this.hc.read(r.terminal, 0)).text,
          type: (text, target) => this.hc.send(r.terminal, text, true, { harness: launcher.id }, target),
          now: () => Date.now(),
          sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
        },
        this.firstTaskOptions,
      );
      this.note(typed.ok ? "info" : "warn", "create", typed.ok ? `first task typed into ${launcher.id} ${r.terminal} after ${typed.waitedMs}ms (${typed.how})` : `first task for ${launcher.id} ${r.terminal} not typed after ${typed.waitedMs}ms: ${typed.reason}`, {
        task: clipChars(task, 200),
        ...telemetry,
      });
      return typed.ok
        ? { ...made, task: "typed" as const, ...telemetry }
        : { ...made, task: "failed" as const, taskNote: typed.reason, ...telemetry };
    },
    "host.metrics": async (params) => {
      if (typeof params !== "object" || Array.isArray(params) || Object.keys(params).length) {
        throw new RpcFailure("bad_request", "host.metrics takes no parameters");
      }
      return this.metrics.read(this.agents);
    },
    "host.info": async () => ({ name: this.opts.config.name || hostname(), platform: platform(), sources: this.sources, version: HOSTD_VERSION, hcVersion: this.hc.version, tools: { ...this.tools(), guard: this.toolUpdater.guardState() }, files: true }),
    "host.migrateServer": async (p, from) => this.serverMigration.migrate(p, from),
    "files.list": async (p) => {
      const hasAgent = typeof p.agent === "string" && p.agent.trim().length > 0;
      const t0 = Date.now();
      if (!hasAgent) {
        const cwdRaw = typeof p.cwd === "string" ? p.cwd.trim() : "";
        const pathRaw = typeof p.path === "string" ? p.path.trim() : "";
        if (!cwdRaw && !pathRaw) {
          throw new RpcFailure("bad_request", "需要提供 agent、cwd 或 path");
        }
        const extraRoots = [this.filesDir, homedir(), tmpdir(), "/tmp"];
        const privateDirs = [
          ...this.privateDirs,
          join(homedir(), ".agents", "credentials"),
          join(homedir(), "Library", "Keychains"),
        ];
        const safeRoot = cwdRaw
          ? (await this.files(() => resolveInside(homedir(), cwdRaw, { privateDirs, extraRoots }))).real
          : homedir();
        const r = await this.listFilesSingleFlight("host", safeRoot, p, { privateDirs, extraRoots });
        this.note("debug", "files", `files.list host "${r.path || "."}" ${r.entries.length}${r.truncated ? "+" : ""} entries ${Date.now() - t0}ms`);
        return r;
      }
      const a = await this.resolveOrRefreshHc(p.agent);
      const r = await this.listFilesSingleFlight("agent", a.cwd, p, { privateDirs: this.privateDirs });
      this.note("debug", "files", `files.list ${a.localId} "${r.path || "."}" ${r.entries.length}${r.truncated ? "+" : ""} entries ${Date.now() - t0}ms`, { agent: a.key });
      return r;
    },
    "files.read": async (p) => {
      const hasAgent = typeof p.agent === "string" && p.agent.trim().length > 0;
      const t0 = Date.now(), extraRoots = [this.filesDir, homedir(), tmpdir(), "/tmp"];
      const privateDirs = [...this.privateDirs, join(homedir(), ".agents", "credentials"), join(homedir(), "Library", "Keychains")];
      try {
        if (!hasAgent) {
          const cwdRaw = typeof p.cwd === "string" ? p.cwd.trim() : "", pathRaw = typeof p.path === "string" ? p.path.trim() : "";
          if (!pathRaw) throw new RpcFailure("bad_request", "需要提供 path");
          const r = await this.files(() => withFileReadDeadline(FILES_READ_HARD_DEADLINE_MS, async (signal) => {
            const safeRoot = cwdRaw ? (await resolveInside(homedir(), cwdRaw, { privateDirs, extraRoots, signal })).real : homedir();
            return readFileSlice(safeRoot, p, { privateDirs, extraRoots, signal });
          }));
          const ms = Date.now() - t0;
          this.note("debug", "files", `files.read host "${r.path}" ${r.bytes}/${r.size} bytes${r.binary ? " binary" : ""} ${ms}ms`);
          emitHostFileReadDiagnostic((l, k, m, d) => this.note(l, k, m, d), { pathOrExt: r.path, ms, bytes: r.bytes, ok: true });
          return r;
        }
        const a = this.resolve(p.agent);
        const r = await this.files(() => withFileReadDeadline(FILES_READ_HARD_DEADLINE_MS, (signal) => readFileSlice(a.cwd, p, { privateDirs, extraRoots, signal })));
        const ms = Date.now() - t0;
        this.note("debug", "files", `files.read ${a.localId} "${r.path}" ${r.bytes}/${r.size} bytes${r.binary ? " binary" : ""} ${ms}ms`, { agent: a.key });
        emitHostFileReadDiagnostic((l, k, m, d) => this.note(l, k, m, d), { pathOrExt: r.path, ms, bytes: r.bytes, ok: true });
        return r;
      } catch (err) {
        emitHostFileReadDiagnostic((l, k, m, d) => this.note(l, k, m, d), { pathOrExt: typeof p.path === "string" ? p.path : undefined, ms: Date.now() - t0, ok: false, error: err });
        throw err;
      }
    },
    "files.search": async (p) => {
      const t0 = Date.now();
      const query = typeof p?.query === "string" ? p.query.trim() : "";
      const mode = p?.mode === "content" ? "content" : "files";
      const extraRoots = [this.filesDir, homedir(), tmpdir(), "/tmp"];
      const privateDirs = [
        ...this.privateDirs,
        join(homedir(), ".agents", "credentials"),
        join(homedir(), "Library", "Keychains"),
      ];
      let root = "";
      const hasAgent = typeof p?.agent === "string" && p.agent.trim().length > 0;
      if (hasAgent) {
        const a = this.resolve(p.agent!);
        if (!a.cwd) {
          throw new RpcFailure("bad_request", "当前会话没有工作目录");
        }
        root = a.cwd;
      } else {
        const cwdRaw = typeof p?.cwd === "string" ? p.cwd.trim() : "";
        if (!cwdRaw) {
          throw new RpcFailure("bad_request", "需要提供 agent 或 cwd");
        }
        const resolved = await this.files(() => resolveInside(homedir(), cwdRaw, { privateDirs, extraRoots }));
        root = resolved.real;
      }
      const r = await this.files(() =>
        searchWorkspaceFiles({
          root,
          query,
          mode,
          limit: p?.limit,
          caseSensitive: p?.caseSensitive,
          includeHidden: p?.includeHidden,
          privateDirs,
        }),
      );
      const hits = mode === "content" ? (r.contentHits?.length ?? 0) : (r.fileHits?.length ?? 0);
      this.note("debug", "files", `files.search (${mode}/${r.engine}) "${root}" ${hits} hits ${Date.now() - t0}ms`);
      return r;
    },
    "files.write": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      const t0 = Date.now();
      const privateDirs = [
        ...this.privateDirs,
        join(homedir(), ".agents", "credentials"),
        join(homedir(), "Library", "Keychains"),
      ];
      const r = await this.files(() => writeFileContent(a.cwd, p, { privateDirs }));
      this.note("info", "files", `files.write ${a.localId} "${r.path}" ${r.size} bytes ${Date.now() - t0}ms`, {
        agent: a.key,
        path: r.path,
        size: r.size,
      });
      return r;
    },
    "files.delete": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      const t0 = Date.now();
      const privateDirs = [
        ...this.privateDirs,
        join(homedir(), ".agents", "credentials"),
        join(homedir(), "Library", "Keychains"),
      ];
      const r = await this.files(() => deleteFileEntry(a.cwd, p, { privateDirs }));
      this.note("info", "files", `files.delete ${a.localId} "${r.path}" (${r.kind}) ${Date.now() - t0}ms`, {
        agent: a.key,
        path: r.path,
        kind: r.kind,
        recursive: Boolean(p.recursive),
      });
      return r;
    },
    "folders.list": async (p) => {
      const hidden = Boolean(p?.hidden);
      return this.files(() => listFolders(p?.path, hidden, { privateDirs: this.privateDirs }));
    },
    "agent.commands": async (p) => {
      const a = await this.resolveOrRefreshHc(p.agent);
      if (a.isShell) return { harness: a.harness, commands: [] };
      const cacheKey = `${a.harness}\0${a.cwd ?? ""}`;
      const [commands, agyVersion] = await Promise.all([
        this.commandsReads.get(cacheKey, () => this.withBgRpc(() => sharedHeavyProbeGate.run(() => scanAgentSlashCommands(a.harness, a.cwd), "high"), "high")), this.agyVersion(a),
      ]);
      return { harness: a.harness, commands, ...(agyVersion ? { agyVersion } : {}) };
    },
    "agent.usage": async (p) => {
      const a = await this.resolveOrRefreshHc(p.agent), isLite = p.lite === true, unifloReady = this.sources.includes("uniflo");
      const key = shouldSkipSessionOfInAgentUsage(a, isLite) ? a.sessionKey : ((await this.sessionOf(p.agent, undefined).catch(() => null)) ?? a.sessionKey);
      const quotaRev = getUsageQuotaRevision(), sessionRev = key ? this.uniflo.sessionRevision(key) : 0;
      const revision = `${quotaRev}:${unifloReady ? 1 : 0}:${sessionRev}:${a.model ?? ""}:${a.turn ?? 0}:${a.contextTokens ?? ""}:${a.costUsd ?? ""}:${isLite ? getUsageWindowCacheStamp() : ""}`;
      return this.usageReads.getOrLoad(`${binding(a)}:${key ?? ""}:${isLite ? "lite" : "full"}`, { revision, ttlMs: isLite ? HOST_USAGE_TTL_LITE_MS : HOST_USAGE_TTL_FULL_MS, staleWhileRevalidateMs: HOST_SWR_STALE_WINDOW_MS, swrWaitMs: this.loadCtrl.pressure === "normal" ? HOST_SWR_REVISION_WAIT_MS : 0, tags: key ? [key, a.key] : [a.key] }, () =>
        this.withBgRpc(() => getAgentUsageReport(a, { uniflo: this.uniflo, unifloReady, sessionKey: key ?? undefined, lite: isLite, quotaRevision: quotaRev })),
      );
    },
    "host.quotas": async (p) => {
      const providerOpt = isManagedAccountProvider((p as { provider?: unknown } | undefined)?.provider)
        ? (p as { provider: ManagedAccountProvider }).provider
        : undefined;
      const res = p?.forceRefresh === true ? await refreshHostOAuthQuotas(providerOpt ? { provider: providerOpt } : undefined) : getHostOAuthQuotas();
      const hostId = this.deviceId || undefined;
      const hostName = this.opts.config.name || hostname() || undefined;
      if (!hostId && !hostName) return res;
      const quotas = res.quotas.map((bar) => ({
        ...bar,
        ...(hostId && !bar.hostId ? { hostId } : {}),
        ...(hostName && !bar.hostName ? { hostName } : {}),
      }));
      const accounts = res.accounts?.map((acc) => ({
        ...acc,
        ...(hostId && !acc.hostId ? { hostId } : {}),
        ...(hostName && !acc.hostName ? { hostName } : {}),
      }));
      return {
        ...res,
        quotas,
        ...(accounts ? { accounts } : {}),
      };
    },
    "accounts.list": async (p) => {
      const provider = p?.provider;
      if (provider !== undefined && !isManagedAccountProvider(provider)) {
        throw new RpcFailure("bad_request", `unsupported account provider: ${String(provider)}`);
      }
      const registry = this.getAccountRegistry();
      const accounts = await registry.listAccounts({
        ...(provider ? { provider } : {}),
        forceRefresh: p?.forceRefresh === true,
        sweepStandby: p?.sweepStandby !== false,
      });
      const hostId = this.deviceId || undefined;
      const hostName = this.opts.config.name || hostname() || undefined;
      return {
        accounts,
        updatedAt: Date.now(),
        ...(hostId ? { hostId } : {}),
        ...(hostName ? { hostName } : {}),
      };
    },
    "accounts.capture": async (p) => {
      this.writable();
      const provider = p?.provider;
      if (provider !== undefined && !isManagedAccountProvider(provider)) {
        throw new RpcFailure("bad_request", `unsupported account provider: ${String(provider)}`);
      }
      const label = typeof p?.label === "string" ? p.label : undefined;
      const registry = this.getAccountRegistry();
      const res = await registry.captureCurrent(provider, label);
      return {
        captured: res.captured,
        accounts: res.accounts,
        updatedAt: Date.now(),
      };
    },
    "accounts.switch": async (p) => {
      this.writable();
      if (!isManagedAccountProvider(p?.provider)) throw new RpcFailure("bad_request", `unsupported account provider: ${String(p?.provider)}`);
      const accountId = typeof p?.accountId === "string" ? p.accountId.trim() : "";
      if (!accountId) throw new RpcFailure("bad_request", "accountId is required");
      const registry = this.getAccountRegistry();
      const switched = await registry.switchAccount(p.provider, accountId);
      if (!switched.ok) return switched;
      await refreshProviderQuotaNow(p.provider).catch(() => undefined);
      const freshAccounts = await registry.listAccounts({ provider: p.provider, sweepStandby: false }).catch(() => switched.accounts);
      const impact = this.getQuotaRecovery().summarizeProviderRunningAgents(p.provider);
      const manual = [...(switched.manualActionRequired ?? []), ...impact.manualActionRequired];
      return { ...switched, accounts: freshAccounts, runningAgentsAffected: impact.runningAgentsAffected, restartedAgentKeys: [], stillOnOldAccountKeys: impact.stillOnOldAccountKeys, ...(manual.length > 0 ? { manualActionRequired: manual } : {}) };
    },
    "accounts.remove": async (p) => {
      this.writable();
      if (!isManagedAccountProvider(p?.provider)) throw new RpcFailure("bad_request", `unsupported account provider: ${String(p?.provider)}`);
      const accountId = typeof p?.accountId === "string" ? p.accountId.trim() : "";
      if (!accountId) throw new RpcFailure("bad_request", "accountId is required");
      return this.getAccountRegistry().removeAccount(p.provider, accountId, { allowActive: p?.allowActive === true });
    },
    "accounts.rename": async (p) => { this.writable(); if (!isManagedAccountProvider(p?.provider)) throw new RpcFailure("bad_request", `unsupported account provider: ${String(p?.provider)}`); return this.getAccountRegistry().renameAccount(p.provider, String(p?.accountId ?? "").trim(), String(p?.label ?? "")); },
    "accounts.dedup": (p) => { if (!p?.dryRun) this.writable(); return this.getAccountPoolSync().dedup(p); },
    "accounts.revealLabels": (p, from) => this.getAccountPoolSync().revealLabels(p, from),
    "accounts.sync.beginReceive": async (p, from) => { this.writable(); return this.getAccountPoolSync().beginReceive(p, from); },
    "accounts.sync.exportSealed": (p, from) => this.getAccountPoolSync().exportSealed(p, from),
    "accounts.sync.importSealed": (p, from) => { this.writable(); return this.getAccountPoolSync().importSealed(p, from); },
    "accounts.switchAndRecover": (p) => { this.writable(); return this.getQuotaRecovery().switchAndRecover(p); }, "accounts.recoverStuck": (p) => { this.writable(); return this.getQuotaRecovery().recoverStuck(p); },
    "accounts.policy.get": async () => this.getQuotaRecovery().getPolicy(), "accounts.policy.set": async (p) => { this.writable(); return this.getQuotaRecovery().setPolicy(p); },
    "accounts.loginStart": (p) => { this.writable(); return this.getQuotaRecovery().startManagedLogin(p); }, "accounts.loginPoll": async (p) => { if (p?.cancel) this.writable(); return this.getQuotaRecovery().pollManagedLogin(p); },
    "host.usage": async (p) => {
      const HOST_USAGE_SWR_TTL_MS = 30_000;
      const HOST_USAGE_GROUP_LIMIT = 12;
      const HOST_USAGE_DAY_LIMIT = 35;
      const window: HostUsageWindow =
        p?.window === "24h" || p?.window === "7d" || p?.window === "30d" ? p.window : "7d";
      const hostId = this.deviceId || undefined;
      const hostName = this.opts.config.name || hostname() || undefined;
      const now = Date.now();
      const cached = this.hostUsageCache.get(window);
      if (!p?.forceRefresh && cached && now - cached.at < HOST_USAGE_SWR_TTL_MS) {
        return cached.result;
      }
      if (!this.sources.includes("uniflo")) return buildEmptyHostUsageResult(window, now, hostId, hostName);
      let inflight = this.hostUsageInflight.get(window);
      if (!inflight) {
        inflight = (async (): Promise<HostUsageResult> => {
          try {
            const [harnessRes, projectRes, modelRes, dayRes] = await Promise.all([
              this.uniflo.usage(window, "harness", HOST_USAGE_GROUP_LIMIT),
              this.uniflo.usage(window, "project", HOST_USAGE_GROUP_LIMIT),
              this.uniflo.usage(window, "model", HOST_USAGE_GROUP_LIMIT),
              this.uniflo.usage(window, "day", HOST_USAGE_DAY_LIMIT),
            ]);
            const byProject = projectRes.rows.map((row) => {
              const raw = row.label || row.key;
              const leaf = raw.replace(/[\\/]+$/, "");
              return { ...row, label: (leaf ? basename(leaf) : raw) || raw };
            });
            const rowCacheRead = harnessRes.rows.reduce((s, r) => s + r.cacheRead, 0) || modelRes.rows.reduce((s, r) => s + r.cacheRead, 0);
            const rowCacheWrite = harnessRes.rows.reduce((s, r) => s + r.cacheWrite, 0) || modelRes.rows.reduce((s, r) => s + r.cacheWrite, 0);
            const total = { ...harnessRes.total, cacheRead: harnessRes.total.cacheRead || rowCacheRead, cacheWrite: harnessRes.total.cacheWrite || rowCacheWrite };
            const result: HostUsageResult = {
              window, since: harnessRes.since ?? dayRes.since, fetchedAt: Date.now(), available: true, hostId, hostName,
              total, byHarness: harnessRes.rows, byProject, byModel: modelRes.rows, byDay: dayRes.rows,
            };
            this.hostUsageCache.set(window, { at: result.fetchedAt, result });
            return result;
          } catch {
            return buildEmptyHostUsageResult(window, Date.now(), hostId, hostName);
          } finally {
            this.hostUsageInflight.delete(window);
          }
        })();
        this.hostUsageInflight.set(window, inflight);
      }
      return inflight;
    },
    // Explicit human input. Never consume a worker receipt or route by a display name.
    "agent.operatorMessage": async (p) => {
      this.writable();
      checkPeerText(p.text);
      const a = this.resolve(p.target?.agent);
      if (!this.matchesWakeRecipient(p.target, a)) throw new RpcFailure("conflict", "目标会话已变化");
      this.sessionRestorer.preferExplicitInput(a); this.transientAutoResume.noteUserSend(a.key, p.text);
      const wake = a.dormant || this.waking.has(a.key) ? await this.wakeDormantAgent(a) : undefined;
      await this.enqueueSerializedTask(a, "operator message", async () => {
        const live = this.resolve(a.key);
        if (!sameRef(wake ? peerRef(wake.agent) : p.target, peerRef(live)) || !(live.programPid || live.sessionKey) || live.isShell || live.exitedToShell || !isKnownAgentHarness(live.harness)) {
          throw new RpcFailure("conflict", "目标会话已变化或暂时无法接收消息");
        }
        assertHcTargetAcceptsInput(live, live.source === "hc" ? this.hc.terminals.get(live.localId) : undefined, {
          makeError: (reason) => new RpcFailure("conflict", formatOperatorTargetGuardError(reason)),
        });
        if (live.source === "hc") {
          if (wake) await this.sendAwoken(wake, p.text, true);
          else await this.hc.send(live.localId, p.text, true, {harness:live.harness,getStatus:()=>live.status});
        } else if (live.source === "herdr") await this.herdr.send(live.localId, p.text, true);
        else throw new RpcFailure("unsupported", "目标会话不可写");
      });
      return {ok:true, delivery:"submitted"};
    },
    "agent.peerMessage": async (p, device) => {
      this.writable();
      if (typeof p.from?.agent !== "string" || typeof p.to?.agent !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.id) || parseAgentKey(p.from?.agent ?? "")?.deviceId !== device) throw new RpcFailure("forbidden", "invalid peer envelope");
      const a = this.resolve(p.to?.agent);
      let wake: WakeBinding | undefined;
      const validate = () => {
        const live = this.resolve(a.key);
        const bound = wake ? matchesPeerInstance(peerRef(wake.agent), peerRef(live)) : this.matchesWakeRecipient(p.to, live);
        if (!bound || (!live.programPid && !live.sessionKey) || live.isShell || live.exitedToShell || !isKnownAgentHarness(live.harness)) throw new RpcFailure("not_found", "agent instance changed");
        return live;
      };
      const liveTarget = validate();
      if (p.reply) {
        this.peerInbox.receiveReply(p.id, peerRef(liveTarget), p.from, device, p.text);
        // Push the reply directly into the original sender's live session so callers
        // actually receive `hrp agents reply` without blind receipt polling.
        if ((this.sendQueues.get(a.key)?.length ?? 0) < PEER_QUEUE_LIMIT) {
          try {
            this.sessionRestorer.preferExplicitInput(a); this.transientAutoResume.noteUserSend(a.key, p.text);
            if (a.dormant || this.waking.has(a.key)) wake = await this.wakeDormantAgent(a);
            await this.enqueueSerializedTask(a, "peer reply", async () => {
              const checkTarget = () => {
                const live = validate();
                assertHcTargetAcceptsInput(live, live.source === "hc" ? this.hc.terminals.get(live.localId) : undefined);
                return live;
              };
              const target = checkTarget();
              const deliveryMode = decidePeerDeliveryMode({
                targetStatus: target.status,
                harness: target.harness,
                source: target.source,
              });
              const cap = getHarnessPeerSteerCapability(target.harness);
              const replyPayload = peerReplyEnvelope(p.id, p.from.agent, p.text);
              const replyTimelineId = `reply:${p.id}`;
              const replyWatermark = target.sessionKey ? this.uniflo.getSessionCausalWatermark(target.sessionKey) : null;
              const replySenderAgent =
                device === this.deviceId
                  ? this.agents.find((x) => x.key === p.from.agent)
                  : this.remoteAgents.get(device)?.find((x) => x.key === p.from.agent);
              let replyRecorded = false;
              try {
                this.peerTimeline.record(
                  {
                    id: replyTimelineId,
                    sender: p.from,
                    alias: replySenderAgent?.name || replySenderAgent?.title,
                    isReply: true,
                    channelLabel: "HRP 协作回复",
                  },
                  peerRef(target),
                  replyPayload,
                  replyWatermark,
                );
                replyRecorded = true; this.peerProjectionRev += 1;
              } catch {
                /* duplicate reply timeline entry */
              }
              try {
                if (wake) await this.sendAwoken(wake, replyPayload, true, checkTarget);
                else if (target.source === "hc") {
                  await this.hc.send(target.localId, replyPayload, true, { harness: target.harness, checkTarget, getStatus: () => target.status });
                  if (deliveryMode === "steer_active" && cap.steerKey) {
                    await this.steerHcTerminalActive(checkTarget, cap.steerKey);
                  }
                } else if (target.source === "herdr") {
                  await this.herdr.send(target.localId, replyPayload, true);
                }
              } catch (sendErr) {
                if (replyRecorded) { this.peerTimeline.forget(replyTimelineId); this.peerProjectionRev += 1; }
                throw sendErr;
              }
            });
          } catch (err) {
            this.log(`[peer.reply] receipt saved, live terminal push skipped (${p.id} -> ${a.key}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return { ok: true, delivery: "reply_received" };
      }

      const sender = device === this.deviceId ? this.agents.find(x => x.key === p.from.agent) : this.remoteAgents.get(device)?.find(x => x.key === p.from.agent);
      if (!sender || sender.dormant || !isKnownAgentHarness(sender.harness) || sender.isShell || sender.exitedToShell || !matchesPeerInstance(p.from, peerRef(sender))) throw new RpcFailure("forbidden", "unknown sending instance");
      this.checkPeerTell(p.text, sender.key, a.key);
      if ((this.sendQueues.get(a.key)?.length ?? 0) >= PEER_QUEUE_LIMIT) throw new RpcFailure("conflict", "peer queue full");
      this.sessionRestorer.preferExplicitInput(a); this.transientAutoResume.noteUserSend(a.key, p.text);
      if (a.dormant || this.waking.has(a.key)) {
        wake = await this.wakeDormantAgent(a);
        validate();
        if ((this.sendQueues.get(a.key)?.length ?? 0) >= PEER_QUEUE_LIMIT) throw new RpcFailure("conflict", "peer queue full");
      }
      this.peerInbox.store(p.id, p.from, wake ? peerRef(wake.agent) : p.to);
      if (wake) {
        if (this.peerWakeRecipients.size >= Host.PEER_SENT_TARGET_CACHE_MAX) this.peerWakeRecipients.delete(this.peerWakeRecipients.keys().next().value!);
        this.peerWakeRecipients.set(p.id, p.to);
      }
      let steered = false;
      let steerMode: PeerSteerMode = "idle";
      try {
        await this.enqueueSerializedTask(a, "peer message", async () => {
          const checkTarget = () => {
            const live = validate();
            assertHcTargetAcceptsInput(live, live.source === "hc" ? this.hc.terminals.get(live.localId) : undefined);
            return live;
          };
          const target = checkTarget();
          const deliveryMode = decidePeerDeliveryMode({
            targetStatus: target.status,
            harness: target.harness,
            interrupt: p.interrupt,
            queueOnly: p.queueOnly,
            source: target.source,
          });
          const cap = getHarnessPeerSteerCapability(target.harness);
          if (p.interrupt && target.status === "working") {
            if (target.source !== "hc") throw new Error("busy harness has no verified interrupt transport");
            await this.interruptHcTerminalAndAwaitIdle(checkTarget);
          }
          const envelope = peerEnvelope(p.id, p.from.agent, p.text);
          const watermark = target.sessionKey ? this.uniflo.getSessionCausalWatermark(target.sessionKey) : null;
          this.peerTimeline.record({
            id: p.id, sender: peerRef(sender), alias: sender.name || sender.title,
            ...(p.requiresReply ? { requiresReply: true } : {}),
          }, peerRef(target), envelope, watermark); this.peerProjectionRev += 1;
          try {
            if (wake) await this.sendAwoken(wake, envelope, true, checkTarget);
            else if (target.source === "hc") {
              await this.hc.send(target.localId, envelope, true, { harness: target.harness, checkTarget, getStatus: () => target.status });
              if (deliveryMode === "steer_active" && cap.steerKey) {
                const steerOutcome = await this.steerHcTerminalActive(checkTarget, cap.steerKey);
                steered = steerOutcome.steered;
                steerMode = steerOutcome.steerMode;
              } else {
                steered = deliveryMode === "native_active";
                steerMode = deliveryMode;
              }
            } else if (target.source === "herdr") {
              await this.herdr.send(target.localId, envelope, true);
              steered = deliveryMode === "native_active";
              steerMode = deliveryMode;
            } else {
              throw new Error("not an interactive harness");
            }
          } catch (error) {
            this.peerTimeline.forget(p.id); this.peerProjectionRev += 1;
            throw error;
          }
        });
      } catch (e) { this.peerInbox.forgetInbound(p.id); this.peerWakeRecipients.delete(p.id); throw e; }
      return { ok: true, delivery: "submitted", steered, steerMode };
    },
    "agent.runtime": async (p) => {
      const a = await this.resolveOrRefreshHc(p.agent), identity = binding(a);
      return this.runtimeViewReads.get(identity, async () => {
        const beforeSig = JSON.stringify(this.runtimeView(a));
        this.runtimeDemand.add(identity);
        await Promise.all([this.refreshProcessViews(), this.readTodos(a, { interactive: true })]);
        const after = this.resolve(p.agent);
        if (binding(after) !== identity) throw new RpcFailure("not_found", "会话已更换");
        const view = this.runtimeView(after);
        if (JSON.stringify(view) !== beforeSig) this.publish();
        return view;
      });
    },
    "agent.process.detail": async (p) => {
      const pid = typeof p.pid === "number" && Number.isSafeInteger(p.pid) ? p.pid : 0;
      if (pid <= 1) throw new RpcFailure("bad_request", "无效的进程 PID");
      const a = this.resolve(p.agent), identity = binding(a);
      let view = this.runtimeView(a);
      let knownProcess = view.processes.find((proc) => proc.pid === pid);
      if (!knownProcess && a.programPid !== pid) {
        await this.refreshProcessViews();
        if (binding(this.resolve(p.agent)) !== identity) throw new RpcFailure("not_found", "会话已更换");
        view = this.runtimeView(a);
        knownProcess = view.processes.find((proc) => proc.pid === pid);
      }
      if (!knownProcess && a.programPid !== pid) {
        throw new RpcFailure("not_found", "该进程不属于当前实例或已结束");
      }
      const recentEvents =
        a.sessionKey && this.sources.includes("uniflo")
          ? (await this.uniflo.events(a.sessionKey, 80, undefined, { priority: "background" }).catch(() => undefined))?.events ?? []
          : [];
      const readTerminalTail = a.localId
        ? async () =>
            a.source === "hc"
              ? await this.hc.snapshotText(a.localId, 160).catch(() => "")
              : a.source === "herdr" && this.sources.includes("herdr")
                ? await this.herdr.read(a.localId, 160).then((r) => r.text).catch(() => "")
                : ""
        : undefined;
      return inspectAgentProcessDetail({
        agent: a,
        pid,
        knownProcess,
        allAgentProcesses: view.processes,
        recentEvents,
        readTerminalTail,
      });
    },
    "agent.models": async (p) => {
      const readModelsOnce = async (allowRetry: boolean): Promise<AgentModelsResult> => {
        const a = await this.resolveOrRefreshHc(p.agent), key = this.modelReadKey(a);
        try {
          return await this.modelReads.get(key, () => this.withBgRpc(async () => {
            const version = this.observedModels.version(a), selection = this.observedModels.selection(a);
            let observed: { currentModel?: string; currentThinking?: string } = {};
            const result = await getAgentModels(a, {
              discovery: this.hotModelCatalog,
              uniflo: this.uniflo, unifloReady: this.sources.includes("uniflo"),
              currentModelOverride: selection?.currentModel, currentThinkingOverride: selection?.currentThinking,
              readTerminalTail: () => this.readModelText(a), onObserved: (value) => { observed = value; },
            });
            const after = this.resolve(p.agent);
            if (binding(after) !== binding(a)) throw new RpcFailure("conflict", "模型状态已更新，请刷新");
            const current = this.modelReadKey(after) === key && version === this.observedModels.version(a);
            if (current && this.observedModels.observe(a, observed, version)) this.publishNow();
            return projectModelReadback(result, this.resolve(p.agent), current ? observed : {});
          }, "high"));
        } catch (err) {
          // Transient sessionKey/PID bind mid-fetch: retry once against the fresh agent binding before failing.
          if (allowRetry && err instanceof RpcFailure && err.code === "conflict") {
            return readModelsOnce(false);
          }
          throw err;
        }
      };
      return readModelsOnce(true);
    },
    "harness.models": async (p) => {
      const rawLauncher = typeof p?.launcher === "string" ? p.launcher.trim() : "";
      if (
        !rawLauncher ||
        rawLauncher.length > 64 ||
        UNSAFE_LAUNCHER_ID_RE.test(rawLauncher) ||
        rawLauncher.startsWith("-")
      ) {
        throw new RpcFailure("bad_request", "无效的 launcher 参数");
      }
      const installed = await this.launchers;
      const low = rawLauncher.toLowerCase();
      const matched =
        installed.find((l) => l.id.toLowerCase() === low) ??
        LAUNCHERS.find((l) => l.argv[0]?.toLowerCase() === low && installed.some((i) => i.id === l.id));
      if (!matched) {
        throw new RpcFailure("not_found", `这台电脑上没有安装程序「${rawLauncher}」`);
      }
      return await getHarnessModels(matched.id, {
        discovery: this.hotModelCatalog,
        refresh: p.refresh === true,
        uniflo: this.uniflo,
        unifloReady: this.sources.includes("uniflo"),
      });
    },
    "agent.setModel": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      return this.enqueueSerializedTask(a, "/model", async () => {
        const current = this.resolve(p.agent);
        let canSwitchStatus =
          ["idle", "done"].includes(current.status) ||
          (current.status === "blocked" && Boolean(current.errored) && !current.interaction);
        if (
          !canSwitchStatus &&
          current.status === "working" &&
          current.source === "hc" &&
          isFalseWorkingCandidateHarness(current.harness) &&
          !this.hasActiveForegroundTurn(current.key, current.sessionKey)
        ) {
          const liveScreen = await this.hc.snapshotText(current.localId, 40).catch(() => "");
          if (
            liveScreen &&
            isFalseWorkingState({ harness: current.harness, status: current.status, screen: liveScreen })
          ) {
            canSwitchStatus = true;
          }
        }
        if (binding(current) !== binding(a) || current.isShell || current.exitedToShell || current.interaction || current.statusKind || current.subscreen || !canSwitchStatus)
          throw new RpcFailure("bad_request", current.status === "working"
            ? "当前轮次仍在运行，可排队等到空闲时切换模型" : "请在同一 Agent 的空闲输入框中切换模型");
        const codex = normalizeSwitchHarness(current.harness) === "codex";
        const hc = current.source === "hc" || (current.source === "herdr" && this.hc.terminals.has(current.localId));
        if (hc && (!current.sessionKey || (current.turn ?? 0) === 0)) {
          const screenCheck = await this.hc.snapshotText(current.localId, 40).catch(() => "");
          const gateInter = screenCheck ? detectScreenInteraction(screenCheck, { harness: current.harness }) : null;
          if (gateInter) {
            this.activeInteractionByAgent.set(current.key, { rawSig: this.rawHcSig(current.localId, current), interaction: gateInter });
            this.publishNow();
            this.note("warn", "model.startup_gate", `blocked agent.setModel while ${current.localId} awaits ${gateInter.kind}`, {
              agent: current.key,
              harness: current.harness,
              kind: gateInter.kind,
            });
            throw new RpcFailure("bad_request", "终端正等待目录信任或授权确认，请先确认后再切换模型");
          }
        }
        const originalBinding = binding(current);
        const checkTarget = () => {
          const live = this.resolve(p.agent);
          const foreground = hc ? this.hc.terminals.get(live.localId)?.foreground : undefined;
          const statusSwitchable =
            ["idle", "done"].includes(live.status) ||
            (live.status === "blocked" && Boolean(live.errored) && !live.interaction);
          if (this.stopped || binding(live) !== originalBinding || (p.target && !matchesSwitchTarget(p.target, live)) ||
              (hc && live.programPid && foreground?.pid !== live.programPid) ||
              live.model !== current.model || live.interaction || live.statusKind || live.subscreen || live.turn !== current.turn ||
              !(statusSwitchable || (canSwitchStatus && current.status === "working" && live.status === "working")) || this.hasActiveForegroundTurn(live.key, live.sessionKey)) {
            throw new RpcFailure("conflict", "会话或状态已更换，请刷新后重试");
          }
        };
        checkTarget();
        const previousModel = current.model;
        const previousThinking = current.thinkingLevel;
        const selection = { currentModel: previousModel, currentThinking: previousThinking };
        // Validate the live recipient before even an idempotent receipt. Never skip role writes.
        validateModelSelection(p);
        if (!p.roleSlot && isModelSelectionCurrent(p, selection)) {
          return { ok: true as const, application: "observed" as const, ...selection, ...observedReceipt(p, selection) };
        }
        this.postSwitchModelRechecks.clear(current.key);
        this.observedModels.invalidate(a);
        this.modelReads.drop(this.modelReadKey(current));
        const result = await applyModelSwitch(current, p, {
          hc: this.hc, herdr: this.herdr, archive: this.uniflo, modelHandoffs: this.modelHandoffs,
          installed: async () => (await this.launchers).map(l => l.id),
          liveHint: () => this.sessionHints.key(harnessId(current.harness), undefined, current.programPid, { agentKey: current.key }),
          active: () => this.resolve(p.agent), publish: () => this.publishNow(), checkTarget,
          ensureRunning: () => { if (this.stopped) throw new RpcFailure("conflict", "服务已关闭"); },
          wrap: (cmd, shell, term) => this.sessionBindings.resume(current.localId, cmd, this.hrpEnabled, shell, term),
          assertForeground: () => {
            const live = this.resolve(p.agent), fg = hc ? this.hc.terminals.get(live.localId)?.foreground : undefined;
            if (this.stopped || binding(live) !== originalBinding || live.isShell || isExitedToShell(live) ||
                live.turn !== current.turn || live.statusKind || (hc && current.programPid && fg?.pid !== current.programPid))
              throw new RpcFailure("not_found", "会话已更换");
          },
        }).finally(() => this.modelReads.drop(this.modelReadKey(current)));
        if (result.kind === "terminal" && (result.modelRoles || !result.outcome))
          return { ok: true as const, application: "configured" as const, modelRoles: result.modelRoles, note: result.note };
        const active = result.kind === "observed" ? result.active : this.resolve(p.agent);
        const { requested, outcome } = result;
        if (!outcome) throw new RpcFailure("conflict", "无法核实模型设置结果");
        if (outcome.status === "rejected" || outcome.status === "failed") throw new RpcFailure("bad_request", outcome.reason || "终端拒绝了模型切换");
        const cleared = this.inlineQuotaErrorByAgent.delete(current.key) || this.unifloTailErrorByAgent.delete(current.key);
        this.lastSendAtByAgent.set(current.key, Date.now()); this.scannedIdleSigByAgent.delete(current.key); this.scheduleInteractionRescan();
        const matched = outcome.status === "confirmed";
        if (result.kind === "observed") this.observedModels.invalidate(active);
        if ((matched && this.observedModels.observe(active, { currentModel: outcome.appliedModel, currentThinking: outcome.appliedEffort })) || cleared) this.publishNow();
        if (!matched) this.postSwitchModelRechecks.schedule({ agent: active, originalBinding, version: this.observedModels.version(active), requested, requestedModel: requested.modelId, requestedThinking: requested.thinkingLevel, previousModel, previousThinking, exactProvider: codex });
        const live = this.resolve(p.agent);
        return {
          ok: true as const, application: matched ? "observed" as const : "submitted" as const, ...modelSwitchReceipt(outcome),
          currentModel: matched ? outcome.appliedModel ?? live.model : live.model, currentThinking: matched ? outcome.appliedEffort ?? live.thinkingLevel : live.thinkingLevel,
          note: matched ? undefined : "命令已提交；当前模型以终端或会话的实际回报为准",
        };
      });
    },
    "agent.btw": async (p) => {
      const a = this.resolve(p.agent);
      const question = typeof p.question === "string" ? p.question.trim() : "";
      if (!question) throw new RpcFailure("bad_request", "question is required");
      return this.btwAsk(a, question, {
        uniflo: this.sources.includes("uniflo") ? this.uniflo : undefined,
        readTerminalTail: a.localId
          ? () =>
              a.source === "herdr" && !this.hc.terminals.has(a.localId!) && this.sources.includes("herdr")
                ? this.herdr.read(a.localId!, 180).then((r) => r.text).catch(() => "")
                : this.hc.snapshotText(a.localId!, 180)
          : undefined,
      });
    },
    "agent.ports": async (p) => {
      const a = this.resolve(p.agent);
      const excludedPorts = new Set<number>([7311]);
      if (this.direct.port) excludedPorts.add(this.direct.port);
      const allAgents = this.agents.some((item) => item.key === a.key) ? this.agents : [...this.agents, a];
      if (p.action === "stop") {
        this.writable();
        if (typeof p.pid !== "number" || typeof p.port !== "number" || p.pid <= 1 || p.port <= 0) {
          throw new RpcFailure("bad_request", "停止服务需要合法的 pid 和 port");
        }
        try {
          const remaining = await stopAgentListeningPort(a, p.pid, p.port, this.hc.terminals, {
            excludedPorts,
            allAgents,
          });
          if (remaining.length > 0) this.agentPortsByKey.set(a.key, remaining);
          else this.agentPortsByKey.delete(a.key);
          this.agentPortsSig = this.computeAgentPortsSig(this.agentPortsByKey);
          this.publishNow();
          return { ports: remaining };
        } catch (err) {
          throw new RpcFailure("bad_request", err instanceof Error ? err.message : String(err));
        }
      }
      const scanned = await scanAgentListeningPorts(allAgents, this.hc.terminals, { excludedPorts });
      const ports = scanned.get(a.key) ?? [];
      this.agentPortsByKey = scanned;
      const sig = this.computeAgentPortsSig(scanned);
      if (sig !== this.agentPortsSig) {
        this.agentPortsSig = sig;
        this.publish();
      }
      return { ports };
    },
    "space.delete": async (p) => {
      this.writable();
      const scheduleRefresh = () => {
        void Promise.resolve().then(() => Promise.resolve()).then(() =>
          Promise.all([
            this.hc.list().catch(() => undefined),
            this.refreshNames().catch(() => undefined),
            this.sources.includes("herdr") ? this.herdr.refreshNow().catch(() => undefined) : Promise.resolve(),
          ]).then(() => this.publishNow()),
        );
      };
      if (this.hc.terminals.size === 0) await this.hc.list().catch(() => undefined);
      const res = await this.app.deleteSpace(p, this.hc, { names: this.names, herdr: this.herdr }).catch((e) => {
        if (e instanceof CloseTargetError) {
          if (e.partial) {
            const pid = e.spaceId;
            this.sessionRestorer.forgetSpace(pid, pid ? undefined : p.spaceName);
            this.appSpacesReads.clear();
            this.publishNow();
            scheduleRefresh();
          }
          throw new RpcFailure(e.code, e.message);
        }
        throw e;
      });
      if (p.spaceName?.trim() === "~") this.dismissedDefaultHomeSpace = true;
      const id = res.spaceId;
      this.sessionRestorer.forgetSpace(id, id ? undefined : p.spaceName);
      this.appSpacesReads.clear();
      this.publishNow();
      scheduleRefresh();
      return { ok: true as const, closedTerminals: res.closedTerminals };
    },
    "git.status": async (p) => {
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => getGitStatus(dir, this.privateDirs));
    },
    "git.diff": async (p) => {
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => getGitDiff(dir, p, this.privateDirs));
    },
    "git.log": async (p) => {
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return { commits: await this.files(() => getGitLog(dir, p.limit, this.privateDirs)) };
    },
    "git.stage": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      await this.files(() => gitStage(dir, p, this.privateDirs));
      return { ok: true as const };
    },
    "git.unstage": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      await this.files(() => gitUnstage(dir, p, this.privateDirs));
      return { ok: true as const };
    },
    "git.discard": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      await this.files(() => gitDiscard(dir, p, this.privateDirs));
      return { ok: true as const };
    },
    "git.commit": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => gitCommit(dir, p.message, this.privateDirs));
    },
    "git.checkout": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => gitCheckout(dir, p, this.privateDirs));
    },
    "git.pull": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => gitPull(dir, this.privateDirs));
    },
    "git.push": async (p) => {
      this.writable();
      const dir = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : p.agent ? this.resolve(p.agent).cwd : undefined;
      return this.files(() => gitPush(dir, this.privateDirs));
    },
    "agent.seen": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      if (a.source === "hc") {
        this.quietRestoredByAddr.delete(a.localId);
        let t = this.hc.terminals.get(a.localId);
        const isDemotedOrDone =
          a.status === "done" ||
          this.falseWorkingByAgent.has(a.key) ||
          this.falseReviewBlockedByAgent.has(a.key);
        if (!t && !isDemotedOrDone) {
          await this.hc.list();
          t = this.hc.terminals.get(a.localId);
        }
        // Same mark the desktop app leaves when the person looks at a finished turn
        // (including turns demoted from false `working`/`blocked` to `"done"`, and
        // terminals reporting `"done"` with missing or `<= 0` turn).
        if (
          t &&
          (HcAdapter.status(t) === "done" ||
            a.status === "done" ||
            this.falseWorkingByAgent.has(a.key) ||
            this.falseReviewBlockedByAgent.has(a.key))
        ) {
          const effectiveTurn =
            typeof t.turn === "number" && Number.isFinite(t.turn) && t.turn > 0 ? t.turn : 0;
          // Turn guard: never let a stale client acknowledge a newer completed turn.
          if (typeof p.turn === "number" && Number.isFinite(p.turn) && effectiveTurn > p.turn) {
            return { ok: true as const };
          }
          const rawSeen: unknown = t.labels?.["herdr.seen"];
          const seen =
            typeof rawSeen === "number"
              ? rawSeen
              : typeof rawSeen === "string" && rawSeen.trim() !== ""
                ? Number(rawSeen)
                : NaN;
          if (!(Number.isFinite(seen) && seen >= effectiveTurn)) {
            const prevLabelVal = t.labels?.["herdr.seen"];
            // Advance local watermark and publish immediately so sidebar transitions `done -> idle`
            // without waiting on `hc.label()` or a blocking `hc.list()` round-trip.
            this.hc.recordSeenWatermark(a.localId, effectiveTurn);
            this.publishNow();
            try {
              await this.hc.label(a.localId, { "herdr.seen": String(effectiveTurn) });
            } catch (err) {
              const cur = this.hc.terminals.get(a.localId);
              if (cur && cur.labels?.["herdr.seen"] === String(effectiveTurn)) {
                if (prevLabelVal === undefined) {
                  const copy = { ...cur.labels };
                  delete copy["herdr.seen"];
                  cur.labels = copy;
                } else {
                  cur.labels = { ...cur.labels, "herdr.seen": prevLabelVal };
                }
                this.publishNow();
              }
              throw err;
            }
          } else if (a.status === "done") {
            this.publishNow();
          }
        }
      } else if (a.source === "herdr") {
        if (a.status === "done") {
          this.herdrSeenDoneKeys.add(a.key);
          this.publishNow();
        }
      }
      return { ok: true as const };
    },
    "terminal.interrupt": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      if (p.expectedSessionKey || p.expectedProgramPid !== undefined) {
        const check = checkAgentDeliveryTarget({ deviceId: this.deviceId, sessionKey: p.expectedSessionKey, programPid: p.expectedProgramPid }, { deviceId: this.deviceId, sessionKey: a.sessionKey, programPid: a.programPid, harness: a.harness, isShell: a.isShell, exitedToShell: isExitedToShell(a) }, { requireOnline: false });
        if (!check.ok) throw new RpcFailure("conflict", check.reason);
      }
      if (a.source !== "hc") {
        await this.herdr.keys(a.localId, ["esc"]);
        return { ok: true as const };
      }
      return { ok: true as const, report: await this.hc.interrupt(a.localId) };
    },
    "terminal.closeIfIdle": (p, from) => this.idleClose.run(p, from),
    "terminal.kill": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      if (a.source === "herdr") {
        await closeHerdrPane(this.herdr, a.localId).catch((e) => {
          if (e instanceof CloseTargetError) throw new RpcFailure(e.code, e.message);
          throw e;
        });
        this.lastTerminalResizeSeq.delete(a.key);
        this.closeStreamsForAgent(a.key, "终端已被关闭");
        this.publishNow();
        return { ok: true as const };
      }
      if (a.source !== "hc") throw new RpcFailure("unsupported", "这个 agent 不是桌面 herdr 开的，从这里关不了");
      if (!this.hc.terminals.has(a.localId)) await this.hc.list().catch(() => undefined);
      try {
        await this.app.closeAgentTerminal({ localId: a.localId }, this.hc, { herdr: this.herdr });
      } catch (e) {
        if (e instanceof CloseTargetError) throw new RpcFailure(e.code, e.message);
        await this.hc.label(a.localId, { "herdr.space": "", "herdr.tab": "", where: "" }).catch(() => {});
        await this.hc.kill(a.localId);
        await this.hc.rm(a.localId).catch(() => {});
      }
      this.hc.terminals.delete(a.localId);
      this.appSpacesReads.clear();
      this.sessionRestorer.forgetTerminal(a.localId);
      this.lastTerminalResizeSeq.delete(a.key);
      this.closeStreamsForAgent(a.key, "终端已被关闭");
      await Promise.all([this.hc.list().catch(() => undefined), this.refreshNames().catch(() => undefined)]);
      this.publishNow();
      return { ok: true as const };
    },
    "herdr.layout": async () => {
      this.needApp();
      let rawSpaces: Array<{
        id: string;
        name: string;
        folder?: string;
        machine?: string | null;
        active?: boolean;
        tabs?: Array<{
          id?: string;
          name?: string;
          active?: boolean;
          settled?: boolean;
          terminals?: Array<{ terminal?: string; pane?: string; app?: string | null; name?: string | null }>;
        }>;
      }> | null = null;
      try {
        rawSpaces = (await this.app.ls()).spaces;
      } catch {
        const docRes = (await this.hc.docGet("herdr-app").catch(() => null)) ?? this.app.readHerdrDocFromDisk();
        const docVal = docRes?.value as HerdrDoc | null | undefined;
        if (docVal && Array.isArray(docVal.spaces)) {
          const activeSpaceId = typeof docVal.activeSpaceId === "string" ? docVal.activeSpaceId : undefined;
          rawSpaces = docVal.spaces.map((s) => ({
            id: s.id,
            name: s.name,
            folder: s.folder,
            machine: typeof s.machine === "string" ? s.machine : null,
            active: activeSpaceId ? activeSpaceId === s.id : Boolean(s.active),
            tabs: (s.tabs ?? []).map((t) => ({
              id: t.id,
              name: t.name,
              active: Boolean(t.active),
              settled: Boolean(t.settled),
              terminals: collectTerminalIdsFromRoot(t.root).map((terminal) => ({ terminal })),
            })),
          }));
        }
      }
      if (!rawSpaces) {
        return { spaces: [] };
      }
      this.agents = this.collect();
      const byLocal = new Map(this.agents.filter((a) => a.source === "hc").map((a) => [a.localId, a]));
      const spaces: LayoutSpace[] = rawSpaces
        .filter((s) => !s.machine)
        .map((s) => ({
          id: s.id,
          name: s.name,
          folder: resolveSpaceFolder(s, this.hc.terminals),
          active: !!s.active,
          tabs: (s.tabs ?? []).map((t) => ({
            id: t.id ?? "",
            name: t.name ?? "",
            active: !!t.active,
            settled: !!t.settled,
            terminals: (t.terminals ?? [])
              .filter((x) => typeof x.terminal === "string")
              .map((x) => {
                const a = byLocal.get(x.terminal!);
                return { terminal: x.terminal!, pane: x.pane ?? undefined, agent: a?.key, title: a?.title ?? x.name ?? undefined, harness: a?.harness ?? x.app ?? undefined, status: a?.status };
              }),
          })),
        }));
      return { spaces };
    },
    "herdr.doc.get": async () => {
      this.needApp();
      return this.herdrDocCoalescer.get(
        () => this.hc.docGet("herdr-app"),
        (v): v is HerdrDoc => Boolean(v && typeof v === "object" && Array.isArray((v as HerdrDoc).spaces)),
        () => this.app.readHerdrDocFromDisk(),
      );
    },
    "herdr.doc.set": async (p) => {
      this.writable();
      this.needApp();
      if (!p?.value || typeof p.value !== "object" || !Array.isArray(p.value.spaces) || typeof p.version !== "number" || !Number.isFinite(p.version)) {
        throw new RpcFailure("bad_request", "herdr.doc.set 需要合法的 value 与 version");
      }
      const res = await this.hc.docSetCas("herdr-app", p.value, p.version);
      if (res.ok) {
        this.appSpacesReads.clear();
        await Promise.all([this.hc.list().catch(() => undefined), this.refreshNames().catch(() => undefined)]);
        this.publishNow();
      }
      return {
        ok: res.ok,
        ...(res.conflict ? { conflict: true } : {}),
        ...(res.value !== undefined
          ? {
              value:
                res.value && typeof res.value === "object" && Array.isArray((res.value as HerdrDoc).spaces)
                  ? (res.value as HerdrDoc)
                  : null,
            }
          : {}),
        version: res.version,
      };
    },
    "herdr.command": async (p) => {
      this.writable();
      this.needApp();
      const args: Record<string, unknown> = { ...(p.args ?? {}) };
      if (typeof args.terminal === "string" && args.terminal.includes("/")) args.terminal = this.resolve(args.terminal).localId;
      let checked: ReturnType<typeof herdrCommandArgs>;
      try {
        const needsInstalled = args.launcher !== undefined && args.launcher !== null;
        checked = herdrCommandArgs(p.command, args, needsInstalled ? await this.installed() : []);
      } catch (e) {
        throw new RpcFailure("bad_request", (e as Error).message);
      }
      let result: unknown;
      if (checked.command === "space.rename") {
        const spId = String(checked.args.id), spName = String(checked.args.name ?? "");
        return executeFastSpaceRenameRpc({
          id: spId, name: spName, windowClosedUntil: this.herdrWindowClosedUntil, isWindowClosedError: isHerdrWindowClosedError,
          viaAppCommand: () => this.app.command(checked.command, checked.args),
          viaDocRename: () => this.app.renameSpaceWhenWindowClosed({ id: spId, name: spName }, this.hc),
          onWindowSlowOrClosed: () => { this.herdrWindowClosedUntil = Date.now() + HERDR_WINDOW_CLOSED_BACKOFF_MS; },
          onWindowHealthy: () => { this.herdrWindowClosedUntil = 0; },
          onRenamed: (r) => { if (this.names && r) this.names.spaces.set(spId, r); this.appSpacesReads.clear(); this.publishNow(); },
          onBackgroundRefresh: () => { void Promise.all([this.hc.list().catch(() => undefined), this.refreshNames().catch(() => undefined)]).then(() => this.publishNow()); },
          wrapError: (e) => new RpcFailure("unsupported", (e as Error).message),
        });
      }
      try {
        const argv = checked.command === "pane.split" && Array.isArray(checked.args.argv) ? checked.args.argv : [];
        const generation = this.sessionBindings.begin(this.hrpEnabled, argv);
        if (generation) checked.args.argv = interactiveAgentPtyArgv(argv, process.platform, undefined, generation);
        result = await this.app.command(checked.command, checked.args);
        if (generation && result && typeof result === "object" && "terminal" in result && typeof result.terminal === "string") {
          this.sessionBindings.attach(result.terminal, generation);
        }
      } catch (e) {
        throw new RpcFailure("unsupported", (e as Error).message);
      }
      this.appSpacesReads.clear();
      await Promise.all([this.hc.list(), this.refreshNames()]);
      this.publishNow();
      return { ok: true as const, result: result ?? undefined };
    },
    "sessions.list": async (p, from) => {
      this.assistantOnly(from);
      const limit = Math.min(Math.max(Number(p.limit ?? 15) || 15, 1), 50);
      const sessions = await this.uniflo.list(typeof p.q === "string" ? p.q.slice(0, 300) : undefined, limit);
      const live = new Map(this.agents.filter((a) => a.sessionKey).map((a) => [a.sessionKey!, a.key]));
      return { sessions: sessions.map((s) => ({ ...s, agent: live.get(s.key) })) };
    },
    "sessions.search": async (p, from) => {
      this.assistantOnly(from);
      if (typeof p.q !== "string" || !p.q.trim()) throw new RpcFailure("bad_request", "要搜什么");
      return this.uniflo.search(p.q.trim().slice(0, 300), Math.min(Math.max(Number(p.limit ?? 8) || 8, 1), 20));
    },
    "palette.search": async (p) => {
      if (typeof p?.q !== "string" || !p.q.trim()) {
        return { contentHits: [], fileHits: [], engine: "empty", tookMs: 0 };
      }
      const scope = p.scope === "content" || p.scope === "files" ? p.scope : "all";
      const limit = Math.min(Math.max(Number(p.limit ?? 12) || 12, 1), 30);
      const filterAgentKeys =
        Array.isArray(p.agentKeys) && p.agentKeys.length > 0
          ? new Set(p.agentKeys.filter((k): k is string => typeof k === "string" && k.length > 0))
          : null;

      const activeAgents = this.agents.filter((a) => !filterAgentKeys || filterAgentKeys.has(a.key));
      const liveBySessionKey = new Map<string, Agent>();
      const roots: PaletteSearchRoot[] = [];
      for (const a of activeAgents) {
        if (a.sessionKey) liveBySessionKey.set(a.sessionKey, a);
        if (a.cwd && a.cwd.trim()) {
          roots.push({ agentKey: a.key, root: a.cwd.trim() });
        }
      }

      const liveTranscripts: PaletteSearchLiveTranscript[] = [];
      const unifloUp = await this.uniflo.available().catch(() => false);
      if (scope !== "files" && unifloUp) {
        const withSessions = activeAgents.filter((a) => Boolean(a.sessionKey)).slice(0, 16);
        const resolved = await Promise.all(
          withSessions.map(async (a) => {
            const filePath = await this.uniflo.sessionSourcePath(a.sessionKey!).catch(() => undefined);
            return filePath ? { a, filePath } : null;
          }),
        );
        for (const item of resolved) {
          if (!item) continue;
          liveTranscripts.push({
            agentKey: item.a.key,
            sessionKey: item.a.sessionKey!,
            harness: item.a.harness,
            ...(item.a.title ? { title: item.a.title } : {}),
            ...(item.a.cwd ? { cwd: item.a.cwd } : {}),
            filePath: item.filePath,
          });
        }
      }

      return runPaletteSearch({
        q: p.q,
        scope,
        limit,
        roots,
        liveTranscripts,
        liveBySessionKey,
        unifloSearch: unifloUp
          ? (q, lim, filter) => this.uniflo.search(q, lim, filter)
          : undefined,
      });
    },
    "sessions.read": async (p, from) => {
      this.assistantOnly(from);
      if (typeof p.session !== "string" || !p.session) throw new RpcFailure("bad_request", "session is required");
      let session: Awaited<ReturnType<UnifloAdapter["info"]>>;
      try {
        session = await this.uniflo.info(p.session);
      } catch {
        throw new RpcFailure("not_found", "这台电脑上没有这个会话");
      }
      const r = await this.uniflo.events(p.session, p.limit ?? 40, p.before);
      return {
        session: { ...session, agent: this.agents.find((a) => a.sessionKey === session.key)?.key },
        events: r.events.flatMap((e) => this.peerTimeline.projectMany(e, undefined, (k, id) => this.resolvePeerSender(k, id))),
        more: r.more,
        nextBefore: r.nextBefore,
      };
    },
    "harness.icons": async (p) => {
      if (!Array.isArray(p.ids) || !p.ids.every((id) => typeof id === "string")) throw new RpcFailure("bad_request", "ids must be a list");
      return { icons: await this.uniflo.icons(p.ids.slice(0, HARNESS_ICON_MAX)) };
    },
    "sessions.usage": async (p, from) => {
      this.assistantOnly(from);
      const groupBy = p.groupBy && ["harness", "model", "cwd", "day", "session"].includes(p.groupBy) ? p.groupBy : "harness";
      return this.uniflo.usage(typeof p.since === "string" ? p.since.slice(0, 40) : undefined, groupBy);
    },
    "sessions.resume": async (p, from) => {
      this.assistantOnly(from);
      this.writable();
      this.needApp();
      this.assertPtyCapacity();
      if (typeof p.session !== "string" || !p.session) throw new RpcFailure("bad_request", "session is required");
      this.agents = this.collect();
      const open = this.agents.find((a) => a.sessionKey === p.session);
      if (open) throw new RpcFailure("bad_request", `这个会话正在「${open.title ?? open.localId}」里开着，不用再开一个`);
      let argv: string[];
      let folder: string | undefined;
      try {
        const r = await this.uniflo.resume(p.session);
        if (!r.supported) throw new Error("这个程序的会话不支持续跑");
        argv = resumeArgv(r.argv, await this.installed());
        folder = r.cwd ? checkFolder(r.cwd) : undefined;
      } catch (e) {
        throw new RpcFailure("unsupported", (e as Error).message);
      }
      const space = typeof p.space === "string" && p.space ? p.space.slice(0, 100) : undefined;
      const r = await this.newTerminal(generation => this.app.open({ space, folder, argv, generation }), withProgramPath(argv), folder, { space });
      await Promise.all([this.hc.list(), this.refreshNames()]);
      return { agent: agentKey(this.deviceId, "hc", r.terminal), space: r.space, terminal: r.terminal };
    },
    "tools.check": async () => this.toolUpdater.checkNow(),
    "tools.update": async (p) => {
      this.writable();
      if (p?.mode !== undefined && p.mode !== "fleet" && p.mode !== "automatic") {
        throw new RpcFailure("bad_request", "未知的更新模式");
      }
      if (p?.mode === "automatic" && !this.shouldAutoUpgrade()) throw new RpcFailure("forbidden", "这台电脑未开启自动安装");
      const force = p?.force === true && p?.mode === undefined;
      return this.toolUpdater.startOrJoinUpdate({ targets: p?.targets, waitMs: p?.waitMs, mode: p?.mode, force }, "defer");
    },
    "tools.updateStatus": async (p) => this.toolUpdater.getStatus(p?.jobId),
    "tools.setAutoUpdate": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (from !== this.deviceId && caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端或本机允许切换自动更新开关");
      }
      if (typeof p?.autoInstall !== "boolean") {
        throw new RpcFailure("bad_request", "autoInstall 必须为布尔值");
      }
      const autoInstall = p.autoInstall;
      const managedInstall = this.isManagedInstall();
      if (autoInstall && !managedInstall) {
        // Refuse before mutating config.json so unmanaged/source checkouts are never polluted on disk.
        return {
          ok: false,
          autoInstall: false,
          autoCheck: this.settings.config.update.autoCheck,
          managedInstall: false,
          triggered: false,
          message: "当前主机以源码/非托管目录运行，不支持开启后台自动更新，请在该电脑手动更新",
          tools: { ...this.tools(), guard: this.toolUpdater.guardState() },
        };
      }
      const configPath = this.settings.path;
      setClientConfigValue("update.autoInstall", autoInstall, configPath);
      if (autoInstall) {
        if (!this.settings.config.update.autoCheck) {
          setClientConfigValue("update.autoCheck", true, configPath);
        }
        if (!this.settings.config.update.checkTools) {
          setClientConfigValue("update.checkTools", true, configPath);
        }
      }
      // Invalidate stat cache so same-second config writes reload immediately.
      this.settingsFileStat = null;
      this.checkSettings({ skipAutoTrigger: true });
      if (!autoInstall) {
        this.toolUpdater.clearDeferredAutomatic();
      } else {
        this.coUpgradedVersions.clear();
        try {
          supersedeTransientFailedWatchdogBlock(findLayout().root);
        } catch {
          // Non-managed/source checkouts have no local watchdog ticket.
        }
      }
      const effectiveAutoInstall = this.shouldAutoUpgrade("hostd");
      const triggered = effectiveAutoInstall ? this.triggerPendingAutoUpdates() : false;
      return {
        ok: true,
        autoInstall: effectiveAutoInstall,
        autoCheck: this.settings.config.update.autoCheck,
        managedInstall,
        triggered,
        tools: { ...this.tools(), guard: this.toolUpdater.guardState() },
      };
    },
    "files.readChunk": async (p) => {
      const a = p.agent ? this.resolve(p.agent) : undefined;
      return this.files(() =>
        this.portal.readChunk({
          agentCwd: a?.cwd,
          path: p.path,
          cwd: p.cwd,
          offset: p.offset,
          length: p.length,
        }),
      );
    },
    "portal.list": async (p) => {
      const a = p.agent ? this.resolve(p.agent) : undefined;
      const [windows, capabilities] = await Promise.all([
        p.includeWindows ? this.portal.listWindows() : Promise.resolve(undefined),
        p.refreshCapabilities ? this.portal.capabilities(true) : p.includeWindows ? this.portal.capabilities(false) : this.portal.fastCapabilities(),
      ]);
      return {
        items: this.portal.listPortals(a?.key),
        ...(windows ? { windows } : {}),
        capabilities,
      };
    },
    "portal.open": async (p, from) => {
      this.writable();
      const a = p.agent ? this.resolve(p.agent) : undefined;
      return this.files(() =>
        this.portal.openPortal({
          viewerId: this.devices.get(from)?.kind === "viewer" ? from : undefined,
          agentKey: a?.key,
          kind: p.kind,
          target: p.target,
          url: p.url,
          windowId: p.windowId,
          reveal: p.reveal,
          title: p.title,
        }),
      );
    },
    "portal.close": async (p, from) => {
      this.writable();
      if (typeof p.portalId !== "string" || !p.portalId) throw new RpcFailure("bad_request", "portalId is required");
      const isViewer = this.devices.get(from)?.kind === "viewer";
      this.portal.closePortal(p.portalId, { destroyBackingSession: isViewer });
      return { ok: true as const };
    },
    "portal.frame": async (p) => {
      if (typeof p.portalId !== "string" || !p.portalId) throw new RpcFailure("bad_request", "portalId is required");
      const res = await this.portal.captureFrame(p.portalId, {
        ...(typeof p.maxWidth === "number" ? { maxWidth: p.maxWidth } : {}),
        ...(typeof p.quality === "number" ? { quality: p.quality } : {}),
        ...(typeof p.showCursor === "boolean" ? { showCursor: p.showCursor } : {}),
      });
      if (res.frame?.rawBytes) {
        const { rawBytes, ...cleanFrame } = res.frame;
        if (!cleanFrame.data) cleanFrame.data = portalBase64(rawBytes);
        return { frame: cleanFrame, item: res.item };
      }
      return { frame: res.frame, item: res.item };
    },
    "portal.input": async (p, from) => {
      this.writable();
      if (typeof p.portalId !== "string" || !p.portalId || !p.input) throw new RpcFailure("bad_request", "portalId and input are required");
      try {
        const r = await this.portal.sendInput(p.portalId, p.input, from);
        return { ok: true as const, ...r };
      } catch (err) {
        if (err instanceof RpcFailure) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/缺少输入注入工具|暂不支持(?:输入类型|按键|指针动作|修饰键)|无图形会话/.test(msg)) {
          throw new RpcFailure("unsupported", msg);
        }
        throw err;
      }
    },
    "portal.fileTicket": async (p) => {
      const t0 = Date.now(), a = p.agent ? this.resolve(p.agent) : undefined;
      try {
        const ticket = await this.files(() => this.portal.issueFileTicket({ agentCwd: a?.cwd, path: p.path, cwd: p.cwd }));
        emitHostFileTicketDiagnostic((l, k, m, d) => this.note(l, k, m, d), { pathOrExt: p.path, ms: Date.now() - t0, bytes: ticket.size, ok: true });
        return ticket;
      } catch (err) {
        emitHostFileTicketDiagnostic((l, k, m, d) => this.note(l, k, m, d), { pathOrExt: p.path, ms: Date.now() - t0, ok: false, error: err });
        throw err;
      }
    },
    "portal.dirList": async (p) => {
      const a = p.agent ? this.resolve(p.agent) : undefined;
      return this.files(() =>
        this.portal.dirList({
          portalId: p.portalId,
          agentCwd: a?.cwd,
          path: p.path,
          hidden: p.hidden,
        }),
      );
    },
    "portal.bundleHtml": async (p) => {
      const a = p.agent ? this.resolve(p.agent) : undefined;
      return this.files(() =>
        this.portal.bundleHtml({
          agentCwd: a?.cwd,
          path: p.path,
          cwd: p.cwd,
        }),
      );
    },
    "portal.observeCommand": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      if (typeof p.command === "string" && p.command.trim()) {
        this.portal.observeSubmittedCommand(a, p.command, "terminal_input");
      }
      return { ok: true as const };
    },
    "portal.egoSpaces": async (p) => {
      return this.portal.listEgoSpaces(p?.serverName);
    },
    "browser.status": async (p, from) => {
      const caller = this.devices.get(from);
      const status = await getBrowserStatus({
        inHostd: true,
        includePreviews: caller?.kind === "viewer" && Boolean(p?.includePreviews),
      });
      if (!this.deviceId || !status.spaces.length) return status;
      return {
        ...status,
        spaces: status.spaces.map((sp) => (sp.hostId ? sp : { ...sp, hostId: this.deviceId })),
      };
    },
    "browser.act": async (p, from) => {
      this.writable();
      if (p?.op === "import_cookies") {
        // Security invariant: decrypted browser cookies must never traverse WebSocket/relay RPC;
        // they are injected exclusively over the local loopback hostd-browser bridge by the desktop Rust process.
        throw new RpcFailure("forbidden", "Cookie 导入仅限本机桌面端受信任回环注入，禁止通过中继传输");
      }
      const caller = this.devices.get(from);
      const canDelegateResume = from === "relay" || caller?.kind === "viewer";
      // Only an authenticated viewer device may perform user-privileged browser actions (`actor: "user"`).
      // Server-verified owner delegation (`ownerDelegatedResume`) is accepted only from the relay or a viewer.
      const safeParams =
        caller?.kind === "viewer"
          ? p
          : {
              ...p,
              actor: "agent" as const,
              ...(canDelegateResume && p?.ownerDelegatedResume === true
                ? { ownerDelegatedResume: true }
                : { ownerDelegatedResume: undefined }),
            };
      try {
        return await runBrowserAct(safeParams, { inHostd: true });
      } catch (err) {
        if (err instanceof BrowserPluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "browser.net": async (p) => {
      if (p.action === "clear") this.writable();
      try {
        return await runBrowserNet(p, { inHostd: true });
      } catch (err) {
        if (err instanceof BrowserPluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "browser.run": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      const canDelegateResume = from === "relay" || caller?.kind === "viewer";
      const safeParams = {
        ...p,
        ...(canDelegateResume && p?.ownerDelegatedResume === true
          ? { ownerDelegatedResume: true }
          : { ownerDelegatedResume: undefined }),
      };
      try {
        return await runBrowserScript(safeParams, { inHostd: true });
      } catch (err) {
        if (err instanceof BrowserPluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.status": async (p) => {
      this.ensureResidentComputerUseBridge();
      return getComputerUseStatus({
        inHostd: true, includeDevices: p?.includeDevices === true, forceRefresh: p?.forceRefresh === true,
      });
    },
    "cu.setWindowMoveConsent": async (p, from) => {
      this.writable();
      return setWindowMoveConsent(getResidentComputerUseEngine(), this.devices.get(from)?.kind, p);
    },
    "cu.doctor": async (p) => {
      this.ensureResidentComputerUseBridge();
      try {
        return await runComputerUseDoctorPlugin(p, { inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.install": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许安装或更新 OpenCU 运行时");
      }
      try {
        const res = await runComputerUseInstall({ ...p, actor: "user" }, { inHostd: true });
        this.ensureResidentComputerUseBridge();
        return res;
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.setup": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许运行 OpenCU 权限授权与初始化");
      }
      if (p?.actor !== "user") {
        throw new RpcFailure("forbidden", 'cu.setup 仅允许 actor="user" 显式触发');
      }
      try {
        const res = await runComputerUseSetup({ ...p, actor: "user" }, { inHostd: true });
        this.ensureResidentComputerUseBridge();
        return res;
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.setEnabled": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许切换 OpenCU 插件开关");
      }
      if (p?.actor !== "user") {
        throw new RpcFailure("forbidden", 'cu.setEnabled 仅允许 actor="user" 显式触发');
      }
      const enabled = Boolean(p?.enabled);
      setClientConfigValue("plugins.computerUse", enabled);
      this.ensureResidentComputerUseBridge();
      if (!enabled) {
        await runComputerUseStop({ all: true, reason: "plugin_disabled", actor: "user" }, { inHostd: true }).catch(() => undefined);
      }
      return { ok: true, enabled };
    },
    "cu.devices": async () => {
      try {
        return await getComputerUseDevices({ inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.act": async (p, from) => {
      this.writable();
      this.ensureResidentComputerUseBridge();
      const caller = this.devices.get(from);
      const canDelegateResume = from === "relay" || caller?.kind === "viewer";
      const safeParams =
        caller?.kind === "viewer"
          ? p
          : {
              ...p,
              actor: "agent" as const,
              ...(canDelegateResume && p?.ownerDelegatedResume === true
                ? { ownerDelegatedResume: true }
                : { ownerDelegatedResume: undefined }),
            };
      try {
        return await runComputerUseAct(safeParams, { inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.takeover": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许接管 Computer Use 会话");
      }
      try {
        return await runComputerUseTakeover({ sessionId: p.sessionId, actor: "user" }, { inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.resume": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许交还 Computer Use 控制权");
      }
      try {
        return await runComputerUseResume({ sessionId: p.sessionId, actor: "user" }, { inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "cu.stop": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅人类操控端 (viewer) 允许执行 Computer Use 人工急停");
      }
      try {
        return await runComputerUseStop({ ...p, actor: "user" }, { inHostd: true });
      } catch (err) {
        if (err instanceof ComputerUsePluginError) {
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },
    "skill.status": async () => {
      return getHrpSkillStatusReport({ configPath: this.settings.path });
    },
    "skill.install": async (p, from) => {
      this.writable();
      const caller = this.devices.get(from);
      if (from !== this.deviceId && caller?.kind !== "viewer") {
        throw new RpcFailure("forbidden", "仅本机或人类操控端 (viewer) 允许一键同步 hrp 技能");
      }
      try {
        return installHrpSkillForDetectedHarnesses({
          configPath: this.settings.path,
          ...(typeof p?.harness === "string" && p.harness.trim() ? { harness: p.harness } : {}),
        });
      } catch (err) {
        throw new RpcFailure("bad_request", err instanceof Error ? err.message : String(err));
      }
    },
    "acp.harnesses": async (p) => {
      const refresh = p?.refresh === true;
      const [harnesses, silentSamples] = await Promise.all([
        this.acpRunner.discoverAcpHarnesses({
          cwd: this.ensureAssistantHome(),
          refresh,
          staleWhileRevalidate: !refresh,
          fastScan: !refresh,
        }),
        this.collectSilentEngineUsageSamples(),
      ]);
      return { harnesses: rankHarnessesByUsage(harnesses, silentSamples) };
    },
    "acp.models": async (p) => {
      const harness = typeof p?.harness === "string" ? p.harness.trim() : "";
      if (!harness) throw new RpcFailure("bad_request", "harness is required");
      try {
        const refresh = p?.refresh === true;
        const probed = await this.acpRunner.probeHarness(harness, {
          cwd: this.ensureAssistantHome(),
          refresh,
          staleWhileRevalidate: !refresh,
          fastScan: !refresh,
          fastScanDiskModelsOnly: !refresh && !supportsCatalogProbe(harness),
        });
        return {
          harness,
          models: probed?.models ?? [],
          ...(probed?.health ? { health: probed.health } : {}),
          ...(!refresh && !probed?.models?.length && !probed?.probeError ? { pending: true } : {}),
          ...(probed?.probeError ? { error: probed.probeError } : {}),
        };
      } catch {
        return { harness, models: [], error: "probe_failed" };
      }
    },
    "acp.prompt": async (p) => {
      this.writable();
      const sessionKey = typeof p?.sessionKey === "string" && p.sessionKey.trim() ? p.sessionKey.trim() : "assistant:main";
      const prompt = typeof p?.prompt === "string" ? p.prompt : "";
      const harness = typeof p?.harness === "string" && p.harness.trim() ? p.harness.trim() : "omp";
      if (!prompt.trim()) {
        throw new RpcFailure("bad_request", "prompt is required");
      }
      const streamId = typeof p?.streamId === "string" && p.streamId.trim() ? p.streamId.trim() : "";
      const fallbacks = Array.isArray(p?.fallbacks) ? p.fallbacks : undefined;
      const requestedDisableNativeTools = p?.disableNativeTools === true;
      const hasIsolatedCandidate =
        requestedDisableNativeTools &&
        (shouldIsolateNativeToolsForHarness(harness, true) ||
          Boolean(fallbacks?.some((f) => shouldIsolateNativeToolsForHarness(f?.harness, true))));
      const requestedPermissionMode =
        p?.permissionMode === "ask" ? "ask" : p?.permissionMode === "full" ? "full" : "auto";
      const resolvedCwd =
        typeof p?.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : this.ensureAssistantHome();
      const acpStartedAt = Date.now();
      const res = await this.acpRunner.runPromptWithFallback({
        sessionKey,
        prompt,
        ...acpPromptExtras(p),
        system: typeof p?.system === "string" ? p.system : undefined,
        harness,
        model: typeof p?.model === "string" && p.model.trim() ? p.model.trim() : undefined,
        effort: typeof p?.effort === "string" && p.effort.trim() ? p.effort.trim() : undefined,
        fallbacks,
        fallbackToRelayModel: p?.fallbackToRelayModel === true,
        permissionMode: requestedPermissionMode,
        ...(hasIsolatedCandidate ? { disableNativeTools: true } : {}),
        ...(p?.clearCooldown === true ? { clearCooldown: true } : {}),
        ...(p?.forceNewSession === true ? { forceNewSession: true } : {}),
        ...(requestedPermissionMode !== "ask"
          ? {
              onPermissionRequest: (req) =>
                evaluateAssistantToolPermission({ ...req, cwd: req.cwd || resolvedCwd }),
            }
          : {}),
        cwd: resolvedCwd,
        timeoutMs: typeof p?.timeoutMs === "number" && Number.isFinite(p.timeoutMs) ? p.timeoutMs : undefined,
        ...(streamId
          ? {
              onReasoning: (delta: string) => {
                if (delta) this.send({ type: "acp_stream", streamId, event: { kind: "reasoning", delta } });
              },
              onDelta: (delta: string) => {
                if (delta) this.send({ type: "acp_stream", streamId, event: { kind: "delta", delta } });
              },
              onToolStep: (step) => {
                this.send({
                  type: "acp_stream",
                  streamId,
                  event: {
                    kind: "tool",
                    toolCallId: step.toolCallId,
                    ...(step.title ? { title: step.title } : {}),
                    ...(step.kind ? { toolKind: step.kind } : {}),
                    ...(step.status ? { status: step.status } : {}),
                    ...(step.detail ? { detail: step.detail } : {}),
                    ...(step.toolName ? { toolName: step.toolName } : {}),
                  },
                });
              },
              onStatus: (ev) => {
                this.send({
                  type: "acp_stream",
                  streamId,
                  event: { kind: "status", phase: ev.type, ...(ev.update ? { detail: ev.update } : {}) },
                });
              },
            }
          : {}),
      });
      if (!res.ok) this.note("warn", "acp.prompt.failed", "ACP 提示词执行失败", buildAcpPromptFailureEvent({ harness, model: p?.model, effort: p?.effort, sessionKey, res, ms: Date.now() - acpStartedAt }));
      return {
        ok: res.ok,
        text: res.text,
        usedHarness: res.usedHarness,
        usedModel: res.usedModel, usedEffort: res.usedEffort, selectionWarning: res.selectionWarning,
        fellBack: res.fellBack,
        fallbackReason: res.fallbackReason,
        ...(res.sessionRotated ? { sessionRotated: true, ...(res.sessionRotationReason ? { sessionRotationReason: res.sessionRotationReason } : {}) } : {}),
        fallbackToModelMode: res.ok ? false : res.fallbackToModelMode,
        steps: res.steps,
        ...(!res.ok ? { error: res.error, reason: res.reason, ...(res.stage ? { stage: res.stage } : {}), ...(res.permission ? { permission: res.permission } : {}) } : {}),
      };
    },
    "acp.cancel": async (p) => {
      const sessionKey = typeof p?.sessionKey === "string" && p.sessionKey.trim() ? p.sessionKey.trim() : "assistant:main";
      return { ok: this.acpRunner.cancel(sessionKey) };
    },
    "actionChain.run": async (p) => {
      this.writable();
      try {
        const cuEngine = isComputerUseEnabled() ? getResidentComputerUseEngine() : undefined;
        // Strip transient `_apiKey` forwarded by trusted Relay before passing params to executor/logs.
        const rawObj = p && typeof p === "object" ? ({ ...(p as unknown as Record<string, unknown>) }) : {};
        const transientApiKey = typeof rawObj._apiKey === "string" ? rawObj._apiKey : undefined;
        delete rawObj._apiKey;
        const cleanParams = rawObj as unknown as typeof p;
        const browserEngine =
          cleanParams?.target?.mode === "browser" ? getResidentAiBrowserEngine() : undefined;
        const resolved = resolveLocalActionChainApiKey(cleanParams?.backend, { apiKey: transientApiKey });
        return await runHostActionChain(cleanParams, {
          capture: this.portal.capture,
          cuEngine,
          browserEngine,
          apiKey: resolved.apiKey || undefined,
        });
      } catch (err) {
        if (err instanceof ActionChainValidationError) {
          throw new RpcFailure("bad_request", err.message);
        }
        throw err;
      }
    },
    "actionChain.cancel": async (p) => {
      this.writable();
      return cancelHostActionChain(p?.runId);
    },
    "actionChain.discover": async () => {
      return await discoverHostActionChainModels();
    },
    "actionChain.probe": async (p) => {
      if (!p || typeof p !== "object" || !p.backend) {
        throw new RpcFailure("bad_request", "backend 参数必填");
      }
      try {
        return await probeHostActionChainBackend(p.backend, {
          apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
        });
      } catch (err) {
        if (err instanceof ActionChainValidationError) {
          throw new RpcFailure("bad_request", err.message);
        }
        throw err;
      }
    },
    "restore.settings.get": async () => {
      syncRestoreSettings(this.opts.config, this.opts.configPath);
      const nextRestore = this.restorePolicy(); this.transientAutoResume.syncEnabled(!this.opts.readOnly && nextRestore.autoResume); return nextRestore;
    },
    "restore.settings.set": async (p) => {
      this.writable();
      if (!isRestoreSettingsPatch(p)) throw new RpcFailure("bad_request", "恢复设置无效");
      const current = this.restorePolicy();
      const changes = { ...p };
      for (const [key, locked] of [
        ["autoResume", current.autoResumeLocked],
        ["autoResumeMode", current.autoResumeModeLocked],
        ["autoContinueOnRestart", current.autoContinueLocked],
      ] as const) {
        if (!locked || changes[key] === undefined) continue;
        if (changes[key] !== current[key]) throw new RpcFailure("forbidden", "此恢复选项已由主机环境锁定");
        delete changes[key];
      }
      try {
        syncRestoreSettings(this.opts.config, this.opts.configPath, changes);
      } catch {
        throw new RpcFailure("internal", "无法保存恢复设置，请检查主机配对与配置文件");
      }
      const nextRestore = this.restorePolicy(); this.transientAutoResume.syncEnabled(!this.opts.readOnly && nextRestore.autoResume); return nextRestore;
    },
    "restore.list": async (p) => {
      if (!this.sources.includes("hc")) {
        const { autoResume, autoResumeMode, autoContinueOnRestart } = this.restorePolicy();
        const crashRecovery = this.sessionRestorer.getCrashRecoverySummary();
        return {
          autoResume, autoResumeAfterCrash: autoResume, autoResumeMode, autoContinueOnRestart,
          autoResuming: false,
          autoResumedCount: 0,
          unifloReady: this.sources.includes("uniflo"),
          trackedLostCount: 0,
          interruptedWorkingCount: 0,
          ...(crashRecovery ? { crashRecovery } : {}),
          items: [],
        };
      }
      const result = await this.sessionRestorer.listRestorable({
        includeUnifloRecent: p?.includeUnifloRecent !== false,
        includeLive: p?.includeLive === true,
        ...(typeof p?.query === "string" ? { query: p.query.slice(0, 200) } : {}),
        ...(typeof p?.cwd === "string" ? { cwd: p.cwd.slice(0, 500) } : {}),
        ...(typeof p?.harness === "string" ? { harness: p.harness.slice(0, 60) } : {}),
        ...(typeof p?.maxAgeHours === "number" && Number.isFinite(p.maxAgeHours) ? { maxAgeHours: p.maxAgeHours } : {}),
        limit: p?.limit,
      });
      const { autoResume, autoResumeMode, autoContinueOnRestart } = this.restorePolicy();
      return { ...result, autoResume, autoResumeMode, autoContinueOnRestart };
    },
    "restore.resume": async (p) => {
      this.writable();
      this.needApp();
      const expectedTargetSessionKey =
        typeof (p as { expectedTargetSessionKey?: unknown } | undefined)?.expectedTargetSessionKey === "string"
          ? (p as { expectedTargetSessionKey: string }).expectedTargetSessionKey.slice(0, 200)
          : undefined;
      const res = await this.sessionRestorer.resumeSession({
        id: typeof p?.id === "string" ? p.id.slice(0, 200) : undefined,
        address: typeof p?.address === "string" ? p.address.slice(0, 80) : undefined,
        sessionKey: typeof p?.sessionKey === "string" ? p.sessionKey.slice(0, 200) : undefined,
        space: typeof p?.space === "string" ? p.space.slice(0, 100) : undefined,
        targetAddress: typeof p?.targetAddress === "string" ? p.targetAddress.slice(0, 80) : undefined,
        replaceTarget: p?.replaceTarget === true,
        ...(expectedTargetSessionKey ? { expectedTargetSessionKey } : {}),
        all: p?.all === true,
      });
      if (res.resumed.length > 0) {
        await Promise.all([this.hc.list().catch(() => undefined), this.refreshNames().catch(() => undefined)]);
        this.publishNow();
      }
      return res;
    },
    "restore.dismiss": async (p) => {
      this.writable();
      const ids = p?.ids;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_RESTORE_DISMISS_IDS ||
          ids.some((id) => typeof id !== "string" || id.length > MAX_RESTORE_ID_LENGTH || !/^(?:term|uniflo):\S+$/.test(id)))) {
        throw new RpcFailure("bad_request", "请提供有效的恢复记录列表");
      }
      const dismissed = this.sessionRestorer.dismissSession({
        ids,
        id: typeof p?.id === "string" ? p.id.slice(0, MAX_RESTORE_ID_LENGTH) : undefined,
        address: typeof p?.address === "string" ? p.address.slice(0, 80) : undefined,
        sessionKey: typeof p?.sessionKey === "string" ? p.sessionKey.slice(0, 200) : undefined,
        all: p?.all === true,
      });
      if (dismissed) this.publishNow();
      return { ok: true as const, dismissed };
    },
    "subagent.send": async (p) => {
      this.writable();
      const a = this.resolve(p.agent);
      const cleanText = typeof p?.text === "string" ? p.text.trim() : "";
      if (!cleanText) {
        throw new RpcFailure("bad_request", "text is required");
      }
      if (cleanText.length > MAX_TERMINAL_SEND_CHARS) {
        throw new RpcFailure("bad_request", `消息过长（最多 ${MAX_TERMINAL_SEND_CHARS} 字符）`);
      }
      const subKey = typeof p?.sub === "string" ? p.sub.trim() : "";
      if (!subKey || subKey.length > 240) {
        throw new RpcFailure("bad_request", "sub is required");
      }
      if (!a.sessionKey) {
        throw new RpcFailure("not_found", "主会话尚未就绪，暂无法路由子 Agent 指令");
      }
      // Strictly verify `sub` descends from `a.sessionKey` so viewers cannot inject into unrelated sessions.
      const target = await this.sessionTarget(a.key, subKey);
      if (!target || target.owner !== sessionOwner(a)) throw new RpcFailure("conflict", "会话已切换");

      const subMeta = this.sources.includes("uniflo")
        ? await this.uniflo.getSessionMeta(subKey).catch(() => null)
        : null;
      const resolvedLocal = this.sources.includes("uniflo")
        ? await this.uniflo.classifySubSession?.(a.sessionKey, subKey).catch(() => null)
        : null;
      const { effectiveRoster, rawLabel } = resolveHostSubagentSendTarget({
        parentHarness: a.harness, subKey, subMeta, resolvedLocal,
        requestedRoster: p.rosterName, requestedSubKind: p.subKind, requestedSubLabel: p.subLabel,
      });

      const relay = buildSubagentRelayMessage({
        text: cleanText,
        rosterName: effectiveRoster,
        subLabel: rawLabel,
      });

      // Try direct Uniflo watchdog peer delivery when the child has an active watchdog channel.
      if (this.sources.includes("uniflo")) {
        const hasWatchdog = await this.uniflo.hasWatchdogPeer(subKey).catch(() => false);
        if (hasWatchdog) {
          requireSessionOwner(target, this.resolve(a.key));
          const delivered = await this.uniflo.sendPeerMessage(subKey, cleanText, a.sessionKey).catch(() => false);
          if (delivered) {
            return {
              ok: true as const,
              delivery: "direct" as const,
              targetLabel: relay.targetLabel,
            };
          }
        }
      }

      // Otherwise route through the verified parent coordinator's serialized send queue.
      requireSessionOwner(target, this.resolve(a.key));
      this.lastSendAtByAgent.set(a.key, Date.now());
      const status = a.status;
      const queued = this.enqueueSend(a, relay.payload, true, "auto");
      const waiting = status === "working";
      this.bumpForegroundGen(a.key);
      const clearedFalseWorking = this.falseWorkingByAgent.delete(a.key);
      const clearedInlineQuota = this.inlineQuotaErrorByAgent.delete(a.key) || this.unifloTailErrorByAgent.delete(a.key);
      if (clearedInlineQuota) {
        this.scannedIdleSigByAgent.delete(a.key);
      }
      if (waiting) {
        this.waits.add(a.key, queued.id, relay.payload, Date.now());
        this.watchWaits();
        this.publish();
      } else if (clearedFalseWorking || clearedInlineQuota) {
        this.publish();
      }
      if (
        this.activeInteractionByAgent.has(a.key) ||
        this.liveQuestionToolByAgent.has(a.key) ||
        clearedInlineQuota
      ) {
        this.scheduleInteractionRescan();
      }
      return {
        ok: true as const,
        delivery: "coordinator_relay" as const,
        targetLabel: relay.targetLabel,
        queued: waiting,
        queueId: queued.id,
      };
    },
    "session.rewind": async (p) => {
      this.writable();
      const pExt = p as { expectedSessionKey?: unknown; expectedProgramPid?: unknown } | undefined;
      const expectedSessionKey = typeof pExt?.expectedSessionKey === "string" && pExt.expectedSessionKey.trim() ? pExt.expectedSessionKey.trim() : undefined;
      const expectedProgramPid = typeof pExt?.expectedProgramPid === "number" && Number.isFinite(pExt.expectedProgramPid) ? pExt.expectedProgramPid : undefined;
      const assertRewindTarget = (cur: Agent, initial?: Agent) => {
        if (cur.isShell || cur.exitedToShell) throw new RpcFailure("unsupported", "普通终端不支持对话回退");
        if (cur.status === "working") throw new RpcFailure("conflict", "Agent 正在运行当前轮，请等待完成或先中断后再回退");
        if (cur.status === "blocked") throw new RpcFailure("conflict", "Agent 正在等待确认，请先处理当前提示后再回退");
        if (expectedSessionKey && cur.sessionKey !== expectedSessionKey) throw new RpcFailure("conflict", "当前会话已切换，请重新选择回退点");
        if (expectedProgramPid !== undefined && cur.programPid !== expectedProgramPid) throw new RpcFailure("conflict", "当前实例已切换，请重新选择回退点");
        if (initial && (cur.localId !== initial.localId || cur.sessionKey !== initial.sessionKey || cur.programPid !== initial.programPid)) {
          throw new RpcFailure("conflict", "当前任务已变化，请重新确认回退");
        }
      };
      const a = this.resolve(p.agent);
      assertRewindTarget(a);
      const mode = p?.mode;
      if (mode !== "native_tui" && mode !== "native_tree" && mode !== "native_undo" && mode !== "native_restore" && mode !== "context_reset_replay") {
        throw new RpcFailure("bad_request", "mode must be native_tui, native_tree, native_undo, native_restore, or context_reset_replay");
      }
      const version = mode === "native_tui" && p.agyVersion ? await this.agyVersion(a) : undefined;
      const capInfo = getRewindCapabilityInfo(a.harness, version === p.agyVersion ? version : undefined);
      const rawMsg = typeof p?.messageText === "string" ? p.messageText : undefined;
      const restoredText = rawMsg === undefined ? undefined : rawMsg.length <= 262_144 ? rawMsg
        : rawMsg.slice(0, rawMsg.charCodeAt(262_143) >= 0xd800 && rawMsg.charCodeAt(262_143) <= 0xdbff ? 262_143 : 262_144);
      const makeTransport = (cur: Agent) =>
        cur.source === "hc" ? this.hc : {
          send: (localId: string, text: string, enter = true) => this.herdr.send(localId, text, enter),
          keys: (localId: string, keys: string[]) => this.herdr.keys(localId, keys),
        };

      if (mode === "native_tui") {
        if (!capInfo.supportsNativeTui) throw new RpcFailure("unsupported", `${a.harness} 不支持原生终端 /rewind，请使用重置上下文并带回消息重发`);
        return await this.enqueueSerializedTask(a, "/rewind", async () => {
          const active = this.resolve(p.agent);
          assertRewindTarget(active, a);
          if (version && this.hc.terminals.get(active.localId)?.foreground?.pid !== a.programPid) throw new RpcFailure("conflict", "当前任务已变化");
          const { commandCapture, commandEffect } = await executeSlashCommand(makeTransport(active), active.localId, active, "/rewind", {
            keepInteractivePickersOpen: true, captureScreen: active.source === "hc", prevSessionKey: active.sessionKey, clearPrompt: active.source === "hc",
          });
          this.falseWorkingByAgent.delete(active.key);
          const panelOpen = commandCapture?.panelState === "interactive_open" || commandEffect?.kind === "interactive_open";
          if (panelOpen) { this.subscreenByAgent.set(active.key, "viewer"); this.publish(); }
          return {
            ok: true as const, mode: "native_tui" as const, capability: capInfo.capability, command: "/rewind",
            ...(restoredText !== undefined ? { restoredText } : {}),
            panelState: panelOpen ? ("interactive_open" as const) : ("none" as const),
          };
        });
      }

      if (mode === "native_tree") {
        if (!capInfo.treeCommand) throw new RpcFailure("unsupported", `${a.harness} 不支持原生分支树 /tree`);
        const treeCmd = capInfo.treeCommand;
        return await this.enqueueSerializedTask(a, treeCmd, async () => {
          const active = this.resolve(p.agent);
          assertRewindTarget(active, a);
          const { commandCapture, commandEffect } = await executeSlashCommand(makeTransport(active), active.localId, active, treeCmd, {
            keepInteractivePickersOpen: true, captureScreen: active.source === "hc", prevSessionKey: active.sessionKey, clearPrompt: active.source === "hc",
          });
          this.falseWorkingByAgent.delete(active.key);
          const panelOpen = commandCapture?.panelState === "interactive_open" || commandEffect?.kind === "interactive_open";
          if (panelOpen) { this.subscreenByAgent.set(active.key, "viewer"); this.publish(); }
          return {
            ok: true as const, mode: "native_tree" as const, capability: capInfo.capability, command: treeCmd,
            ...(restoredText !== undefined ? { restoredText } : {}),
            panelState: panelOpen ? ("interactive_open" as const) : ("none" as const),
          };
        });
      }

      if (mode === "native_undo") {
        if (!capInfo.undoCommand) throw new RpcFailure("unsupported", `${a.harness} 不支持原生撤销 /undo`);
        let steps = 1;
        if (p?.undoSteps !== undefined) {
          if (typeof p.undoSteps !== "number" || !Number.isInteger(p.undoSteps) || p.undoSteps < 1 || p.undoSteps > 50) {
            throw new RpcFailure("bad_request", "undoSteps must be an integer between 1 and 50");
          }
          steps = p.undoSteps;
        }
        const undoCmd = capInfo.supportsUndoSteps && steps > 1 ? `${capInfo.undoCommand} ${steps}` : capInfo.undoCommand;
        return await this.enqueueSerializedTask(a, undoCmd, async () => {
          const active = this.resolve(p.agent);
          assertRewindTarget(active, a);
          const { commandCapture, commandEffect } = await executeSlashCommand(makeTransport(active), active.localId, active, undoCmd, {
            keepInteractivePickersOpen: true, captureScreen: active.source === "hc", prevSessionKey: active.sessionKey, clearPrompt: active.source === "hc",
          });
          this.falseWorkingByAgent.delete(active.key);
          const panelOpen = commandCapture?.panelState === "interactive_open" || commandEffect?.kind === "interactive_open";
          if (panelOpen) { this.subscreenByAgent.set(active.key, "viewer"); this.publish(); }
          return {
            ok: true as const, mode: "native_undo" as const, capability: capInfo.capability, command: undoCmd,
            ...(restoredText !== undefined ? { restoredText } : {}),
            boundaryTs: commandEffect?.boundaryTs || Date.now(),
            panelState: panelOpen ? ("interactive_open" as const) : ("none" as const),
          };
        });
      }

      if (mode === "native_restore") {
        if (!capInfo.restoreCommand) throw new RpcFailure("unsupported", `${a.harness} 不支持原生文件检查点恢复`);
        const restoreCmd = capInfo.restoreCommand;
        return await this.enqueueSerializedTask(a, restoreCmd, async () => {
          const active = this.resolve(p.agent);
          assertRewindTarget(active, a);
          const { commandCapture, commandEffect } = await executeSlashCommand(makeTransport(active), active.localId, active, restoreCmd, {
            keepInteractivePickersOpen: true, captureScreen: active.source === "hc", prevSessionKey: active.sessionKey, clearPrompt: active.source === "hc",
          });
          this.falseWorkingByAgent.delete(active.key);
          const panelOpen = commandCapture?.panelState === "interactive_open" || commandEffect?.kind === "interactive_open";
          if (panelOpen) { this.subscreenByAgent.set(active.key, "viewer"); this.publish(); }
          return {
            ok: true as const, mode: "native_restore" as const, capability: capInfo.capability, command: restoreCmd,
            ...(restoredText !== undefined ? { restoredText } : {}),
            panelState: panelOpen ? ("interactive_open" as const) : ("none" as const),
          };
        });
      }

      // `context_reset_replay`: cleanly reset context with the harness's supported reset command (`/clear`, `/new`, or `/newtask`),
      // NEVER sending unsupported raw `/rewind` text to PTY.
      if (!isKnownAgentHarness(a.harness) || a.exitedToShell) throw new RpcFailure("unsupported", "当前会话不支持重置");
      const resetCmd = capInfo.resetCommand;
      return await this.enqueueSerializedTask(a, resetCmd, async () => {
        const active = this.resolve(p.agent);
        assertRewindTarget(active, a);
        if (!isKnownAgentHarness(active.harness)) throw new RpcFailure("unsupported", "当前会话不支持重置");
        const { commandEffect } = await executeSlashCommand(makeTransport(active), active.localId, active, resetCmd, {
          keepInteractivePickersOpen: false, captureScreen: active.source === "hc", prevSessionKey: active.sessionKey, clearPrompt: active.source === "hc",
        });
        const boundaryTs = commandEffect?.boundaryTs || Date.now();
        this.handleSessionReset(active, resetCmd, boundaryTs);
        return {
          ok: true as const, mode: "context_reset_replay" as const, capability: capInfo.capability, command: resetCmd,
          ...(restoredText !== undefined ? { restoredText } : {}),
          boundaryTs, panelState: "none" as const,
        };
      });
    },
    "assistant.service.list": (p, from) => { this.requireAssistantServiceCaller(from); return handleAssistantServiceRpc("assistant.service.list", p, this.assistantServices); },
    "assistant.service.register": (p, from) => { this.requireAssistantServiceCaller(from); this.writable(); return handleAssistantServiceRpc("assistant.service.register", p, this.assistantServices); },
    "assistant.service.restart": (p, from) => { this.requireAssistantServiceCaller(from); this.writable(); return handleAssistantServiceRpc("assistant.service.restart", p, this.assistantServices); },
    "assistant.service.logs": (p, from) => { this.requireAssistantServiceCaller(from); return handleAssistantServiceRpc("assistant.service.logs", p, this.assistantServices); },
    "assistant.service.stop": (p, from) => { this.requireAssistantServiceCaller(from); this.writable(); return handleAssistantServiceRpc("assistant.service.stop", p, this.assistantServices); },
  };

  private requireAssistantServiceCaller(from: string): void {
    if (from !== "relay" && this.devices.get(from)?.kind !== "viewer") {
      throw new RpcFailure("forbidden", "仅授权客户端或助理可管理宿主机托管服务");
    }
  }
}
