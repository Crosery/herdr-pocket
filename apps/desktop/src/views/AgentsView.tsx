import { canShowPendingResponse } from "../../../../packages/protocol/src/traceStage.ts";
import { canInterruptFocused } from "../lib/interactionScope";
import { isSplitMotionActive } from "../shell/splitMotion";
import { openSettingsFrame } from "../shell/shellStore";
import { ChatAgentErrorCard } from "../components/ChatAgentErrorCard";
import { useAgentQuotaRecoveryCardProps } from "../components/QuotaQuickSwitchSection";
import { acknowledgeAgentAttention } from "../lib/attentionCenter";
import { subscribeSecondTick } from "../lib/energyClock";
import { resolveChatCtrlCDomContext, shouldForwardChatCtrlC } from "../lib/chatCtrlC";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { AlertCircle, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bot, Brain, ChevronDown, ChevronRight, Clock, Folder, FolderGit2, FolderOpen, FolderTree, Gauge, GitBranch, Laptop, Menu, Paperclip, Pencil, Plus, Radio, RefreshCw, ScreenShare, Search, Send, Square, Terminal, Trash2, X, Zap } from "lucide-react";
import { PUT_LIMITS, agentProgram, createUsageRequests, extractSessionDeltaAnchor, mergeLiteUsageReport, applyRows, buildHarnessSwitchCommands, formatEffortLabel, isModelSelectionCurrent, isModelSwitchConfirmed, codexSwitchTarget, matchesSwitchTarget, shouldQueueChatPrompt, normalizeSwitchHarness, parseModelSwitchText, pickInlineQuotaSummary, resolveEffectiveModelId, resolveThinkingLevelsForModel, sameMessage, sanitizePlausibleModelId, stripModelEffortSuffix, textWithFiles, type Agent, type AgentModelsResult, type AgentStatus, type AgentUsageReport, type ConvEvent, type Device, type LaunchOption, type OmpModelRole, type SlashCommandItem, type SpaceInfo, type SubSession } from "@herdr-pocket/protocol";
import { EmptyState, PocketBadge, PocketButton, PocketCard, PocketErrorBoundary, PocketIconButton, PocketTooltip, PocketInput, PocketModal, PocketSelect, PocketSwitch, fs, overlayStore, useToast } from "../components/PocketUI";
import { ChatTurnRail } from "../components/ChatTurnRail";
import { hasMultipleTurns } from "../lib/chatTurnGeometry";
import { advanceChatThread, seedChatThread, advanceSendKeys, segmentThread, type ChatThread, type SendKeys, type ThreadSegment } from "../lib/chatThreadLedger";
import { isSpacerIntersectingViewport } from "../lib/chatWindow";
import { useChatWindow } from "../lib/useChatWindow";
import { POCKET_SELECT_SUBAGENT_EVENT, setSwarmMessageSignals, setSwarmSubsSnapshot, type PocketSelectSubagentDetail } from "../components/harnesses/swarmSubsStore";
import { AUTO_RESUME_MAX_RETRIES, AUTO_RESUME_PROMPT, autoResumeStore, computeAutoResumeDelayMs, detectAutoResumeCandidate, setAgentAutoResumeEnabled } from "../lib/autoResume";
import { useClientConfig } from "../lib/config";
import { POCKET_PEER_CARD_TOGGLE_EVENT, PeerReturn, type PocketPeerCardToggleDetail } from "../components/PeerMessageRow";
import { AgentUsageCard, type UsageAnchorRect } from "../components/AgentUsageCard";
import { getAgentUsageSnapshot, setAgentUsageSnapshot, useAgentUsageSnapshot } from "../lib/agentUsageStore";
import { BtwSideDrawer, executeAgentBtw, type BtwTurn } from "../components/BtwSideDrawer";
import { ChatRuntimePinBar, extractClientFallbackTodoList, type ChatRuntimePinBarState } from "../components/ChatRuntimePinBar";
import { publishAgentRecentEventsForProcessDetail } from "../components/ProcessDetailModal";
import { canAutoFocusDomTarget } from "../lib/focusGuard";
import { clearClientFallbackTodoList, publishClientFallbackTodoList, syncClientFallbackTodoScope } from "../lib/floatingDock";
import { resolveTimelineTurn, type TimelineTurn } from "../lib/liveTurnPresentation";
import { ChatInlineImageThumb, ChatInlineVideoCard, ChatTimelineRows, UserRowItem, CommandResultCard, InlineImageStrip, InlineVideoStrip, clockStr, collectDesktopLiveArrivalItems } from "../components/ChatTimeline";
import { createLiveArrivalTracker, updateLiveArrivalTracker } from "../lib/smoothStream";
import { COMPOSER_SLASH_CHIP_PLACEHOLDER, ComposerSlashChip } from "../components/ComposerSlashChip";
import { DropRail } from "../components/DropRail";
import { ComposerAttBackdrop } from "../components/ComposerAttBackdrop";
import { syncComposerMirrorGeometry } from "../lib/composerMirror";
import { PortalViewerModal } from "../components/PortalViewerModal";
import { SessionPortalPiP } from "../components/SessionPortalPiP";
import { FolderExplorerModal, normalizeFolderKey } from "../components/FolderExplorerModal";
import { VendorAvatar, XiaoyangOrb, statusTone } from "../components/MascotAndVendor";
import { hasPromptEvidence, promptIdentity, promptStatus } from "../lib/agentPromptEvidence";
import { CHOICE_SCREEN_LINES, currentPromptDeck, inspectAgentPrompt, sendVerifiedMenuAction } from "../lib/agentPromptGuard";
import { AskQuestionDeck } from "../components/AskQuestionDeck";
import { ModelBrandIcon } from "../components/ModelBrandIcon";
import { ModelSwitchDropdown } from "../components/ModelSwitchDropdown";
import { SlashCommandPopup } from "../components/SlashCommandPopup";
import { RewindModal, extractRewindTurnsFromEvents } from "../components/RewindModal";
import {
  SubagentCatalogTrigger,
  SubagentComposerBar,
  SubagentHeaderLineage,
  type SubagentOptimisticNotice,
} from "../components/SubagentNav";
import { TerminalSurface } from "../components/TerminalSurface";
import { PaneFindBar } from "../components/PaneFindBar";
const MemoTerminalSurface = memo(TerminalSurface);
import {
  PANE_FIND_EVENT,
  DEFAULT_PANE_FIND_OPTIONS,
  consumePendingChatJump,
  isPaneElementActive,
  type PaneFindEventDetail,
  type PaneFindOptions,
} from "../lib/paneFind";
import { createChatFindScan, pinChatMatch, resolveChatFind, type ChatFindTarget } from "../lib/chatFindTarget";
import { revealChatRange } from "../lib/chatFindRange";
import { captureRewindTarget, createAgentSearchPager, rewindOwner, type RewindTarget } from "@herdr-pocket/protocol";
import "../styles/chat-search-target.css";
import { fetchOlderHistoryPageWithRetry } from "../lib/olderHistoryResilience";
import {
  buildChoiceSelectKeys, createChoiceReader, type AskDeckActionKind,
  resolveAsyncQuestionOptionReply, resolveAsyncQuestionWriteInReply,
  shouldMarkAskCallSubmitted,
} from "../lib/askQuestion";
import { computeTurnTelemetry, fmtPctClean } from "../lib/turnTelemetry";
import { copyToClipboard } from "../lib/bridge";
import { extractImageTargets, extractVideoTargets, computeArrowStepAcrossTokens, findAdjacentAttachmentToken, findStagedAttachmentTokens, snapCollapsedCaretOutsideTokens, formatAttachmentPlaceholder, insertAttachmentPlaceholders, nextAttachmentPlaceholderIndex, parseOutgoingMessageSegments, removeAttachmentPlaceholder, splitComposerAttachmentTokens } from "../lib/chatImages";
import { MAX_PAGINATED_EVENTS, createBufferedEventMerger, foldConvEvents, foldConvEventsIncremental, mergeConvEvents, reconcileSessionEventsBatch, resolveSessionTrackTransition, type BufferedEventMerger, type ChatRow, type IncrementalFoldCache, type SessionEventsBatchKind, type SessionOwner } from "../lib/chatFold";
import { ChatReadingSession, chatReadingOwner } from "../lib/chatReadingSession";
import { CHAT_AUTO_FILL_BUFFER_PX, CHAT_AUTO_FILL_BURST_PAGES, CHAT_AUTO_FILL_MAX_ROUNDS, CHAT_HISTORY_LOAD_EDGE_PX, CHAT_LAYOUT_GAP_SETTLE_DELAY_MS, CHAT_SMOOTH_SCROLL_SETTLE_MS, CHAT_USER_SCROLL_UP_SLOP_PX, CHAT_USER_WHEEL_UP_GRACE_MS, bufferedChatPosition, computeClampedBottomScrollTop, computeOverscrollPastBottomPx, computeSessionReplacePagination, createChatLayoutGapReporter, foregroundTailKeep, isPureProgrammaticScrollEcho, pressureTailPosition, reconcilePinnedChatScroll, rememberChatTailSizes, restoreReadingAnchor, shouldAutoFillOlderHistory, shouldContinueAutoFillBurst, shouldPageHistory, type ReadingAnchor } from "../lib/chatLayoutTelemetry";
import { startInlineSubagentStream } from "../lib/inlineSubagentStream";
import { canUseChatUi } from "../shell/agentInfo";
import { resolveLocalDirectLauncherArgv } from "../lib/fastLocalCreate";
import {
  INITIAL_EVENTS_FETCH_LIMIT,
  INITIAL_LOADING_REVEAL_DELAY_MS,
  createSessionPrefetcher,
  getCachedSessionEvents,
  invalidateCachedSession,
  isLiveBusyAgent,
  resolveChatLoadPlan,
  resolveInitialSessionFetchOptions,
  resolveSessionNotFoundVerdict,
  setCachedSessionEvents,
  shouldPrewarmTermToChat,
  sliceTailAtPosBoundary,
} from "../lib/sessionEventsCache";
import { createSessionEventsRetryGuard, extractResponseCooldownFailure, isUnifloEventsCooldownError, parseSessionEventsError, resolveChatEmptyNoticeState, type SessionEventsFailureInfo } from "../lib/chatEmptyNotice";
import { ChatEmptyStateNotice, ChatHistoryTopStatus, PlainShellChatTimeline } from "../components/ChatEmptyStateNotice";
import {
  BUILTIN_SLASH,
  builtinSlashCommands,
  classifySlashAction,
  extractSlashQuery,
  matchSlashCommands,
  mergeSlashCommands,
  normalizeLeadingBackslashCommand,
  parseLeadingSlashToken,
  parseQuickResumeCommand,
  parseQuickRewindCommand,
  resolveRewindTurnTarget,
  restoreComposerDraftWithRewind,
  type SlashCategory,
} from "../lib/slashCommands";
import { parseTerminalChatTranscript, shellTurnMatchesCommand } from "../lib/terminalChat";
import {
  cancelPendingModelSwitch,
  chatQueueStore,
  clearAgentChatQueueState,
  closeInteractiveCommandPanel,
  dismissCapturedCommand,
  dismissOutgoingSend,
  drainAgentQueueIfReady,
  enqueuePrompt,
  injectTerminalQueuedNow,
  interruptAndSendQueuedPrompt,
  interruptComposerNow,
  moveQueuedPromptToTop,
  popQueuedPromptForEdit,
  pruneOutgoingSends,
  removeQueuedPrompt,
  retryFailedSend,
  schedulePendingModelSwitch,
  sendPromptNow,
  steerComposerNow,
  steerQueuedPromptNow,
  subscribeCommandEffect,
  useAgentChatQueue,
  type OutgoingSend,
} from "../lib/chatQueue";
import {
  dedupeCapturedAgainstRows,
  filterTerminalQueuedItems,
  isAgentTurnBusy,
  reconcileOutgoingGated,
} from "../lib/chatQueueLogic";
import {
  reconcileAttachmentsWithComposerText,
  resizeComposerTextarea,
  useComposerInput,
  useImeKeyGuard,
} from "../lib/composerKeys";
import { computeSlashChipLayout, type SlashChipLayout } from "../lib/slashChipLayout";
import { AgentQuickMenu, type QuickMenuState } from "../components/AgentQuickMenu";
import {
  CROSS_HOST_WORKSPACE_DROP_ERROR,
  bindRestoredComposerDraftTarget,
  buildDesktopRpcFenceParams,
  canRestoreStashedUnsentDraft,
  canStashUnsentDraftForEdit,
  clearRestoredComposerDraftTarget,
  clearStashedUnsentDraft,
  getRestoredComposerDraftTarget,
  getStashedUnsentDrafts,
  isStashedDraftIdentityPending,
  isStashedDraftSessionMismatch,
  popStashedUnsentDraftForEdit,
  snapshotDesktopDeliveryTarget,
  stashUnsentDraftForEdit,
  subscribeStashedUnsentDrafts,
  verifyDesktopLiveTarget,
} from "../lib/agentDeliveryGuard";
import { prepareDroppedFiles, revokeAttachment, stageWorkspaceDragItem, type StagedAttachment } from "../lib/dropPreview";
import {
  clearComposerDraft,
  getComposerDraft,
  setComposerDraftAttachments,
  setComposerDraftText,
  subscribeComposerDrafts,
} from "../lib/composerDrafts";
import {
  INITIAL_COMPOSER_HISTORY_STATE,
  buildMergedPromptHistory,
  canCycleHistoryAtCaret,
  computeHistoryCaretPosition,
  recordComposerHistory,
  shouldInterruptChatOnEscape,
  stepComposerHistory,
  type ComposerHistoryDirection,
  type ComposerHistoryState,
} from "../lib/composerHistory";
import { endWorkspaceDrag, hasPaneDrag, hasPanelDrag, hasTabDrag, hasWorkspaceDrag, readWorkspaceDrag } from "../lib/fileDrag";
import { collectDroppedFilesSafe, filterTrustedOsDraggedItems, readOsDraggedPaths, snapshotDroppedDataTransfer, stageOsDraggedItems } from "../lib/finderDrop";
import {
  computeCaretAfterTokenRemoval,
  extractClipboardDataFiles,
  resolveDeferredInsertionSelection,
  shouldRecoverResetCaret,
  shouldRestoreComposerFocus,
  tryHandleNativeClipboardPaste,
  type ChatPasteInsertRange,
} from "../lib/chatPasteBridge";
import { ensureLocalHostDeviceId, localHostIdStore, useLocalHostDeviceId } from "../lib/fonts";
import { invalidateModelCatalogCache, updateAgentRoleModel, useAutoAgentModelMeta } from "../lib/modelCatalogClient";
import {
  formatModelSwitchReason,
  getRememberedModelEffort,
  rememberModelEffort,
  resolveModelSwitchOutcome,
  type ModelSwitchRpcResponse,
  type ModelSwitchStatusCode,
} from "../lib/modelSwitchStatus";
import { AGENT_SET_MODEL_RPC_TIMEOUT_MS, COLD_START_AUTO_RETRY_BANNER_TEXT, computeColdStartEventsRetryDelayMs, createPostSwitchModelRefresher, isModelSwitchTimeoutError, isTransientColdStartEventsError, reconcileModelSwitchAfterTimeout } from "../lib/postSwitchModelRefresh";
import { isLinuxWebKitUserAgent } from "../lib/terminalWebglPool";
import { hasWorkingSubagents, isOnlySubagentsWorking, listGroup } from "../shell/agentInfo";
import { SpaceTileIcon } from "../shell/spaceIcon";
import { openFileTab, openRecoveryModal, openSubagentAside, shellStore } from "../shell/shellStore";
import { shortcutText } from "../shell/shortcuts";
import { SpatialHint } from "../shell/useModifierHoldHints";
import { logAction } from "../lib/log";
import { trackSessionBindRetry, trackSessionUnbound } from "../lib/uiTelemetry";
import { native } from "../lib/native";
import { RichMarkdown } from "../lib/markdown";
import { getInstalledPluginCommands, pluginStore } from "../lib/extensions";
import { openAgentFileTarget } from "../lib/openFileTarget";
import { ingestPortalStreamEvent } from "../lib/portalClient";
import { pingRelay, readCoalescer, rpcCall, subscribeStream } from "../lib/relay";
import {
  AGENT_SEEN_ACK_DELAY_MS,
  acknowledgeAgentAndSpaceSiblings,
  canMarkAgentSeenWhenActive,
  optimisticallyMarkAgentSeenInLiveStore,
  revertOptimisticAgentSeenInLiveStore,
} from "../lib/agentSeenOptimistic";
import {
  STATUS_LABEL,
  agentSpace,
  agentTitle,
  allAgents,
  greeting,
  liveStore,
  findAgent,
  settleAgentPrompt,
  relTime,
  settingsStore,
  spacedTitle,
  updateSettings,
} from "../lib/store";

type GroupKey = "blocked" | "working" | "done" | "idle" | "offline";
const GROUPS: { key: GroupKey; title: string }[] = [
  { key: "blocked", title: "需要你" },
  { key: "working", title: "工作中" },
  { key: "done", title: "已完成" },
  { key: "idle", title: "空闲" },
  { key: "offline", title: "离线" },
];

const byRecent = (x: Agent, y: Agent) => (y.statusSince ?? y.updatedAt) - (x.statusSince ?? x.updatedAt);

/** Shortens `s` to `max` characters with an ellipsis (placeholders cannot ellipsize in CSS). */
function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

const USAGE_POLL_SETTLE_DELAY_MS = 150;
const USAGE_POLL_STEADY_DELAY_MS = 500;
const USAGE_POLL_MIN_INTERVAL_MS = 2_500;
const USAGE_POLL_COALESCE_WINDOW_MS = 120;
/** One-shot follow-up delay when hostd's OAuth quota SWR cache is still warming on cold start. */
const USAGE_QUOTA_WARMUP_RETRY_MS = 4_000;
/** Gentle foreground background refresh cadence for OAuth quotas in Chat and Terminal modes. */
const USAGE_QUOTA_REFRESH_INTERVAL_MS = 60_000;
const TERMINAL_USAGE_FALLBACK_ANCHOR_WIDTH_PX = 120;
const TERMINAL_USAGE_FALLBACK_ANCHOR_INSET_PX = 12;
const TERMINAL_USAGE_FALLBACK_ANCHOR_HEIGHT_PX = 4;

function fmtCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

type GroupMode = "space" | "status";
const EMPTY_FRESH_LIVE_IDS: ReadonlySet<string> = new Set();

const GROUP_MODE_KEY = "herdr-pocket-agents-group";
const FOLDED_SPACES_KEY = "herdr-pocket-folded-spaces";
const STATUS_RANK: Record<GroupKey, number> = { blocked: 0, working: 1, done: 2, idle: 3, offline: 4 };

function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or storage off: the choice lasts for this session only.
  }
}

const LONG_PRESS_MS = 500;

export function AgentRow({
  agent,
  offline,
  selected,
  dark,
  sub,
  onOpen,
  onMenu,
}: {
  agent: Agent;
  offline: boolean;
  selected: boolean;
  dark: boolean;
  sub: string;
  onOpen: () => void;
  onMenu: (x: number, y: number, sheet: boolean) => void;
}) {
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
  };
  const title = agentTitle(agent);
  const subWorkingCount = !offline ? (agent.subagentsWorking ?? 0) : 0;
  const subWorking = !offline && hasWorkingSubagents(agent);
  const subagentOnly = !offline && isOnlySubagentsWorking(agent);
  const effectiveStatus: AgentStatus = subagentOnly ? "working" : promptStatus(agent);
  const totalSubs = Math.max(agent.subagents ?? 0, subWorkingCount);
  return (
    <button
      className={`agent-row${selected ? " selected" : ""}${effectiveStatus === "blocked" && !offline ? " needs-you" : ""}`}
      title={title}
      onClick={() => {
        if (press.current?.fired) {
          press.current = null;
          return;
        }
        onOpen();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        cancel();
        onMenu(e.clientX, e.clientY, false);
      }}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse") return;
        const { clientX: x, clientY: y } = e;
        cancel();
        press.current = {
          x,
          y,
          fired: false,
          timer: window.setTimeout(() => {
            if (press.current) press.current.fired = true;
            onMenu(x, y, true);
          }, LONG_PRESS_MS),
        };
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 8) cancel();
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
    >
      <VendorAvatar harness={agent.harness} isShell={agent.isShell} dark={dark} size={42} />
      <div className="grow" style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <div style={{ flex: 1, minWidth: 0, fontWeight: 800, fontSize: fs(14.5) }} className="truncate">
            {title}
          </div>
          <span style={{ flexShrink: 0 }}>
            <PocketBadge
              tone={offline ? "neutral" : statusTone(effectiveStatus)}
              pulse={!offline && (effectiveStatus === "working" || effectiveStatus === "blocked")}
            >
              {offline ? "离线" : subagentOnly ? "子 Agent 运行中" : STATUS_LABEL[effectiveStatus]}
            </PocketBadge>
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span className="faint truncate" style={{ flex: 1, minWidth: 0 }}>
            {sub}
          </span>
          <span className="faint num" style={{ fontSize: fs(11.5), flexShrink: 0, whiteSpace: "nowrap" }}>
            {relTime(agent.statusSince ?? agent.updatedAt)}
          </span>
        </div>
        {agent.listeningPorts?.length || totalSubs > 0 ? (
          <div
            className="agent-row-badges"
            style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 2, minWidth: 0 }}
          >
            {agent.listeningPorts?.length ? (
              <span
                className="v3-port-chip mono"
                style={{ maxWidth: "100%" }}
                title={`监听端口 ${agent.listeningPorts.map((p) => `:${p.port}`).join("、")}`}
              >
                <Radio size={9.5} aria-hidden />
                <span>:{agent.listeningPorts[0]?.port}{agent.listeningPorts.length > 1 ? ` +${agent.listeningPorts.length - 1}` : ""}</span>
              </span>
            ) : null}
            {totalSubs > 0 ? (
              <span
                className={subWorking ? "v3-subagent-chip" : "v3-port-chip"}
                style={
                  subWorking
                    ? { maxWidth: "100%" }
                    : {
                        maxWidth: "100%",
                        background: "var(--lav-soft)",
                        borderColor: "color-mix(in srgb, var(--lavender) 35%, transparent)",
                        color: "var(--ink)",
                      }
                }
                title={
                  subWorking
                    ? `${subWorkingCount}/${totalSubs} 个子 Agent 运行中`
                    : `${totalSubs} 个子 Agent`
                }
              >
                <Bot size={9.5} aria-hidden />
                <span className="num">
                  {subWorking
                    ? totalSubs > subWorkingCount
                      ? `子任务 ${subWorkingCount}/${totalSubs} 运行中`
                      : `子任务 ${subWorkingCount} 运行中`
                    : totalSubs}
                </span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </button>
  );
}

const ELAPSED_DURATION_TICK_MS = 1_000;
const STALE_WORKING_RECHECK_DELAY_MS = 5_000;

function formatCompactRunElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m ${String(remSec).padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${String(remMin).padStart(2, "0")}m`;
}

/**
 * Isolated 1Hz elapsed-duration leaf so working turns never force 1Hz full-tree
 * reconciliation of the entire AgentDetailPanel.
 */
const ElapsedDurationText = memo(function ElapsedDurationText({
  since,
  active,
  className,
}: {
  since: number | null;
  active: boolean;
  className?: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active || since === null) return;
    setNowMs(Date.now());
    return subscribeSecondTick((ts) => setNowMs(ts));
  }, [active, since]);

  if (since === null) return null;
  const text = formatCompactRunElapsed(nowMs - since);
  if (!text) return null;
  return <span className={className}>{text}</span>;
});

export function AgentTurnStatus({ turn, active }: { turn: TimelineTurn; active: boolean }) {
  if (turn.owner) return null;
  return (
    <div className="t3-working-row" role="status" aria-live="polite">
      <Brain size={13} className="t3-working-ic" />
      <span className="t3-live-shine">思考中</span>
      <ElapsedDurationText since={turn.startedAt} active={active} className="t3-working-elapsed mono" />
    </div>
  );
}

export interface SubagentHeadInfo {
  trail: SubSession[];
  rootSubs: SubSession[];
  activeSubs: SubSession[];
  knownCount: number;
  onGoRoot: () => void;
  onSelectCrumbIndex: (idx: number) => void;
  onSelectSub: (s: SubSession, ancestors: SubSession[]) => void;
  onOpenAside: (s: SubSession, ancestors: SubSession[]) => void;
  onRefresh: () => void;
}

export const CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS = 1_500;

export interface ChatReturnCatchupInput {
  prevMode: "chat" | "term";
  nextMode: "chat" | "term";
  prevVisible: boolean;
  nextVisible: boolean;
  streamHibernated: boolean;
  isShell: boolean;
  /** False on a cold first-ever visit to chat where the initial 200-event fetch will run; defaults to true. */
  chatVisited?: boolean;
  /** True when the panel just switched to a different agent (main session effect handles initial load); defaults to false. */
  agentChanged?: boolean;
  lastCatchupAt: number;
  nowMs: number;
  minIntervalMs?: number;
}

const TERM_TO_CHAT_PREWARM_DELAY_MS = 120;
// Background cadence after the existing foreground retry sequence is exhausted.
const BACKGROUND_BIND_INTERVAL_MS = 12_000;
const ON_DEMAND_BIND_RPC_TIMEOUT_MS = 8_000;
const ON_DEMAND_BIND_RETRY_DELAYS_MS = [1_200, 2_400, 4_000, 6_000] as const;

const SESSION_EVENTS_GONE_RE = /(?:\bHTTP\s+(?:404|410)\b|:\s*(?:404|410)(?:\s|$)|\b(?:404\s+not\s+found|410\s+gone|not_found|session_not_found)\b)/i;
export function isSessionEventsGoneError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "string") return SESSION_EVENTS_GONE_RE.test(err);
  if (typeof err !== "object") return false;
  const r = err as { code?: unknown; status?: unknown; httpStatus?: unknown; message?: unknown; error?: unknown };
  const st = typeof r.httpStatus === "number" ? r.httpStatus : typeof r.status === "number" ? r.status : 0;
  if (st === 404 || st === 410) return true;
  const code = typeof r.code === "string" ? r.code.trim().toLowerCase() : "";
  return code === "not_found" || code === "session_not_found" || code === "gone" || SESSION_EVENTS_GONE_RE.test(typeof r.message === "string" ? r.message : typeof r.error === "string" ? r.error : "");
}

const termToChatPrefetcher = createSessionPrefetcher(
  (deviceId, agentKey, limit) => rpcCall(deviceId, "session.events", { agent: agentKey, limit }, 6_000),
  { concurrency: 2, ttlMs: 15_000, limit: 160 },
);

/**
 * Pure transition predicate for deciding whether returning to ChatUI
 * (`term -> chat` or `visible: false -> true` within the 45s hibernation window)
 * should eagerly pull a lightweight `session.events` catch-up batch.
 */
export function shouldTriggerChatReturnCatchup({
  prevMode,
  nextMode,
  prevVisible,
  nextVisible,
  streamHibernated,
  isShell,
  chatVisited = true,
  agentChanged = false,
  lastCatchupAt,
  nowMs,
  minIntervalMs = CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS,
}: ChatReturnCatchupInput): boolean {
  if (isShell || agentChanged || !chatVisited) return false;
  if (!nextVisible || nextMode !== "chat") return false;
  // Un-hibernating flips sessionStreamPaused true -> false and triggers a full initial load; skip duplicate fetch.
  if (streamHibernated) return false;
  const enteredChatFromTerm = prevMode !== "chat" && nextMode === "chat";
  const becameVisibleInChat = !prevVisible && nextVisible;
  if (!enteredChatFromTerm && !becameVisibleInChat) return false;
  // Explicit term -> chat always catches up immediately even inside the tab-flap cooldown.
  if (enteredChatFromTerm) return true;
  const cooldown = Math.max(0, Number.isFinite(minIntervalMs) ? minIntervalMs : CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS);
  const elapsed = nowMs - lastCatchupAt;
  if (cooldown > 0 && lastCatchupAt > 0 && elapsed >= 0 && elapsed < cooldown) {
    return false;
  }
  return true;
}

const CHAT_DOM_HIBERNATE_MIN_EVENTS = 120;
const CHAT_DOM_HIBERNATE_IDLE_MS = 300_000;
const STREAM_HIBERNATE_IDLE_MS = 60_000;
export const CHAT_FOREGROUND_MAX_EVENTS = 240;
export const CHAT_FOREGROUND_KEEP_EVENTS = 180;
export const CHAT_HIDDEN_TRIM_MAX_EVENTS = 100;
export const CHAT_HIDDEN_TRIM_KEEP_EVENTS = 80;
export const CHAT_HIDDEN_TRIM_DELAY_MS = 15_000;

export interface BoundedChatTailWindowResult {
  events: ConvEvent[];
  olderCursor: string | undefined;
  trimmed: boolean;
}

/**
 * Bounds the rendered ChatUI tail window using `sliceTailAtPosBoundary` so shared-`pos` Uniflo steps
 * are never split and trimming only occurs when a valid `olderCursor` preserves lossless scroll-up pagination.
 */
export function computeBoundedChatTailWindow(
  events: readonly ConvEvent[],
  maxEvents: number,
  keepEvents: number,
  currentOlderCursor: string | undefined,
): BoundedChatTailWindowResult {
  const cap = Math.max(1, Math.floor(maxEvents));
  const keep = Math.max(1, Math.min(cap, Math.floor(keepEvents)));
  if (events.length <= cap) {
    return { events: events.slice(), olderCursor: currentOlderCursor, trimmed: false };
  }
  const sliced = sliceTailAtPosBoundary(events, keep);
  if (sliced.length >= events.length) {
    return { events: events.slice(), olderCursor: currentOlderCursor, trimmed: false };
  }
  const firstPos = typeof sliced[0]?.pos === "string" ? sliced[0].pos.trim() : "";
  if (!firstPos) {
    return { events: events.slice(), olderCursor: currentOlderCursor, trimmed: false };
  }
  return { events: sliced, olderCursor: firstPos, trimmed: true };
}
const CHAT_FIND_HIGHLIGHT_OUTLINE = "2px solid var(--accent, var(--primary))";
const CHAT_FIND_HIGHLIGHT_OFFSET = "3px";
const CHAT_FIND_HIGHLIGHT_RADIUS = "10px";
const CHAT_FIND_HIGHLIGHT_SHADOW = "var(--ring-focus)";
const CHAT_FIND_MATCH_ATTR = "data-chat-find-active";

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function didAcceptOutgoingSend(
  agentKey: string,
  prevOutgoing: readonly OutgoingSend[] | undefined,
  prevLastId: string | undefined,
): boolean {
  const nextOutgoing = chatQueueStore.get().outgoingByAgent[agentKey];
  const nextLastId = nextOutgoing?.[nextOutgoing.length - 1]?.id;
  return Boolean(nextLastId && nextOutgoing !== prevOutgoing && nextLastId !== prevLastId);
}

const AGENT_COMMANDS_CACHE_TTL_MS = 30_000;
const AGENT_COMMANDS_CACHE_MAX_ENTRIES = 64;

interface AgentCommandsCacheEntry {
  agyVersion?: string;
  commands: SlashCommandItem[];
  fetchedAt: number;
}

const agentCommandsCache = new Map<string, AgentCommandsCacheEntry>();
const agentCommandsInFlight = new Map<string, Promise<AgentCommandsCacheEntry>>();

function fetchAgentCommandsCached(
  deviceId: string,
  harness: string,
  cwd: string | undefined,
  agentKey: string,
): Promise<AgentCommandsCacheEntry> {
  const cacheKey = `${deviceId}|${harness}|${cwd ?? ""}`;
  const now = Date.now();
  const cached = agentCommandsCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < AGENT_COMMANDS_CACHE_TTL_MS) {
    return Promise.resolve(cached);
  }
  const existing = agentCommandsInFlight.get(cacheKey);
  if (existing) return existing;

  const pending = rpcCall(deviceId, "agent.commands", { agent: agentKey })
    .then((res) => {
      const entry: AgentCommandsCacheEntry = {
        agyVersion: res?.agyVersion,
        commands: Array.isArray(res?.commands) ? res.commands : [],
        fetchedAt: Date.now(),
      };
      agentCommandsCache.set(cacheKey, entry);
      if (agentCommandsCache.size > AGENT_COMMANDS_CACHE_MAX_ENTRIES) {
        const oldestKey = agentCommandsCache.keys().next().value;
        if (oldestKey !== undefined) agentCommandsCache.delete(oldestKey);
      }
      return entry;
    })
    .finally(() => {
      if (agentCommandsInFlight.get(cacheKey) === pending) {
        agentCommandsInFlight.delete(cacheKey);
      }
    });
  agentCommandsInFlight.set(cacheKey, pending);
  return pending;
}

export const AgentDetailPanel = memo(function AgentDetailPanel({
  agent,
  initialTab = "chat",
  mode,
  onModeChange,
  onBack,
  onOpenWorkbench,
  onSubHeadChange,
  mobile = false,
  embedded = false,
  portalHost = true,
  splitPaneCount = 1,
  focused = true,
  visible = true,
}: {
  agent: Agent;
  initialTab?: "chat" | "term";
  mode?: "chat" | "term";
  onModeChange?: (mode: "chat" | "term") => void;
  onBack?: () => void;
  onOpenWorkbench?: (agentKey: string) => void;
  onSubHeadChange?: (info: SubagentHeadInfo | null) => void;
  mobile?: boolean;
  /** Inside a v3 pane: the pane header already shows harness, title, folder, and mode switcher. */
  embedded?: boolean;
  /** Whether this pane instance should mount the floating per-terminal portal window. */
  portalHost?: boolean;
  /** Number of panes in the hosting split tab (skips hidden terminal prewarm when > 1). */
  splitPaneCount?: number;
  /** Whether this pane holds focus within a split tab. */
  focused?: boolean;
  /** Whether the hosting tab/slot is currently visible on screen. */
  visible?: boolean;
}) {
  const toast = useToast();
  const quotaErrorRecoveryProps = useAgentQuotaRecoveryCardProps(agent);
  const localHostId = useLocalHostDeviceId();
  const hostOnline = liveStore.use((s) => s.devices[agent.deviceId]?.online ?? true);
  // Primitive key keeps `hostSources` referentially stable across device heartbeat snapshots
  // so the session stream / `session.events` effect never tears down or flashes on poll ticks.
  const hostSourcesKey = liveStore.use((s) => s.devices[agent.deviceId]?.sources?.join(",") ?? "");
  const hostSources = useMemo<string[] | undefined>(
    () => (hostSourcesKey ? hostSourcesKey.split(",") : undefined),
    [hostSourcesKey],
  );
  const hostHasUniflo = !hostSources || hostSources.length === 0 || hostSources.includes("uniflo");
  const chatDisplayMode = settingsStore.use((s) => s.chatDisplayMode);
  const [chatInitialLoading, setChatInitialLoading] = useState<boolean>(() => {
    const exited = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
    if (agent.isShell || exited || !agent.sessionKey) return false;
    const cached = getCachedSessionEvents(agent.key, agent.sessionKey);
    return !(cached && cached.events.length > 0);
  });
  const [chatBindingSession, setChatBindingSession] = useState(false);
  const [bindFailed, setBindFailed] = useState(false);
  const [sessionEventsError, setSessionEventsError] = useState<SessionEventsFailureInfo | null>(null);
  const [subEventsError, setSubEventsError] = useState<SessionEventsFailureInfo | null>(null);
  const [subInitialLoading, setSubInitialLoading] = useState(false);
  const [retryingEvents, setRetryingEvents] = useState(false);
  const [coldAutoRetrying, setColdAutoRetrying] = useState(false);
  const coldRetryTimerRef = useRef<number | null>(null);
  const coldRetryGenRef = useRef(0);
  const clearColdRetryTimer = useCallback((invalidateInFlight = true) => { if (invalidateInFlight) coldRetryGenRef.current += 1; if (coldRetryTimerRef.current !== null) { window.clearTimeout(coldRetryTimerRef.current); coldRetryTimerRef.current = null; } setColdAutoRetrying(false); }, []);
  const eventsRetryGuardRef = useRef(createSessionEventsRetryGuard());
  const goneSessionRef = useRef<string | null>(null);
  const activeSubKeyRef = useRef<string | undefined>(undefined);
  const [chatInitialLoadingRevealed, setChatInitialLoadingRevealed] = useState(false);
  useEffect(() => {
    if (!chatInitialLoading && !chatBindingSession && !subInitialLoading) {
      setChatInitialLoadingRevealed(false);
      return;
    }
    const timer = window.setTimeout(() => setChatInitialLoadingRevealed(true), INITIAL_LOADING_REVEAL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [chatInitialLoading, chatBindingSession, subInitialLoading]);
  const [tab, setTab] = useState<"chat" | "term">(mode ?? initialTab);
  useEffect(() => {
    if (mode === undefined) setTab(initialTab);
  }, [initialTab, mode]);
  const activeMode: "chat" | "term" = mode ?? tab;
  const selectMode = (m: "chat" | "term") => {
    if (m !== activeMode) {
      logAction("ui", "ui.mode", { mode: m });
    }
    setTab(m);
    onModeChange?.(m);
  };
  const [termVisited, setTermVisited] = useState(activeMode === "term");
  const [chatVisited, setChatVisited] = useState(activeMode === "chat");
  const modeVisitKeyRef = useRef(agent.key);
  useEffect(() => {
    if (modeVisitKeyRef.current !== agent.key) {
      modeVisitKeyRef.current = agent.key;
      setTermVisited(activeMode === "term");
      setChatVisited(activeMode === "chat");
      return;
    }
    if (activeMode === "chat") {
      setChatVisited(true);
    }
  }, [activeMode, agent.key]);
  useEffect(() => {
    if (activeMode === "term") {
      setTermVisited(true);
      return;
    }
    const isLocalDesktopHost = native.available() && Boolean(localHostId && agent.deviceId === localHostId);
    if (
      !termVisited &&
      splitPaneCount <= 1 &&
      visible &&
      hostOnline &&
      isLocalDesktopHost &&
      (agent.source === "hc" || agent.source === "herdr") &&
      !isLinuxWebKitUserAgent()
    ) {
      // Fast idle pre-warm for local desktop terminals makes Chat <-> Terminal switches instantaneous without mount flicker,
      // while avoiding hidden xterm canvas bloat and terminal.read/resize RPC storms on remote, web, or multi-pane split Chat sessions.
      const timer = window.setTimeout(() => setTermVisited(true), 32);
      return () => window.clearTimeout(timer);
    }
  }, [activeMode, agent.deviceId, agent.source, hostOnline, localHostId, splitPaneCount, termVisited, visible]);

  // Symmetric fast pre-warm for Terminal -> ChatUI: while viewing a non-shell agent in Terminal mode,
  // warm `sessionEventsCache` in the background so switching to ChatUI renders cached history on Frame 0 (<1ms).
  useEffect(() => {
    const exited = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
    const hasCached = Boolean(getCachedSessionEvents(agent.key, agent.sessionKey)?.events.length);
    if (
      !shouldPrewarmTermToChat({
        activeMode,
        visible,
        isShell: Boolean(agent.isShell),
        exitedToShell: exited,
        sessionKey: agent.sessionKey,
        hostSources,
        hasCached,
      })
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void termToChatPrefetcher.prefetch(agent.deviceId, agent.key, agent.sessionKey);
    }, TERM_TO_CHAT_PREWARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [activeMode, agent, hostSources, visible]);

  const [eventsState, setEventsState] = useState<ChatThread>(() =>
    seedChatThread(agent.sessionKey ?? null, getCachedSessionEvents(agent.key, agent.sessionKey)?.events),
  );
  const events = eventsState.events;
  const hydratedFromSwrRef = useRef(eventsState.events.length > 0);
  const activeMergerRef = useRef<BufferedEventMerger | null>(null);
  const clearBoundaryTsRef = useRef<number>(0);
  const lastSessionClearedAtRef = useRef<number | undefined>(agent.sessionClearedAt);
  const [sessionClearedNotice, setSessionClearedNotice] = useState<{
    command?: string;
    ts: number;
    text: string;
  } | null>(null);
  const eventsStateRef = useRef(eventsState);
  eventsStateRef.current = eventsState;
  const eventsLenRef = useRef(0);
  eventsLenRef.current = events.length;
  const [olderCursor, setOlderCursor] = useState<string | null>(
    () => getCachedSessionEvents(agent.key, agent.sessionKey)?.olderCursor ?? null,
  );
  const olderCursorRef = useRef(olderCursor);
  useLayoutEffect(() => {
    olderCursorRef.current = olderCursor;
  }, [olderCursor, eventsState.sessionKey]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const [loadOlderError, setLoadOlderError] = useState(false);
  const loadOlderErrorRef = useRef(loadOlderError);
  loadOlderErrorRef.current = loadOlderError;
  const [hasLoadedOlder, setHasLoadedOlder] = useState(false);
  const chatGapReporterRef = useRef<ReturnType<typeof createChatLayoutGapReporter> | null>(null);
  if (!chatGapReporterRef.current) chatGapReporterRef.current = createChatLayoutGapReporter();
  const lastObservedClientHeightRef = useRef(0);
  const prevModeRef = useRef(activeMode);
  const prevVisibleRef = useRef(visible);
  const [atBottom, setAtBottom] = useState(true);
  const clientCfg = useClientConfig();
  const turnRailEnabled = clientCfg.experimental?.chatTurnRail !== false;
  const autoResumeEnabled = autoResumeStore.use((s) =>
    s.byAgent[agent.key] !== undefined ? s.byAgent[agent.key]! : s.defaultEnabled,
  );

  const [autoResumePending, setAutoResumePending] = useState<{
    errorId: string;
    summary: string;
    attempt: number;
    remainSec: number;
  } | null>(null);
  const autoResumeHandledErrorIdRef = useRef<string | null>(null);
  const autoResumeStreakRef = useRef<number>(0);
  const autoResumeTimerRef = useRef<number | null>(null);
  const autoResumeTickRef = useRef<number | null>(null);

  const cancelPendingAutoResume = useCallback(() => {
    if (autoResumeTimerRef.current !== null) {
      window.clearTimeout(autoResumeTimerRef.current);
      autoResumeTimerRef.current = null;
    }
    if (autoResumeTickRef.current !== null) {
      window.clearInterval(autoResumeTickRef.current);
      autoResumeTickRef.current = null;
    }
    setAutoResumePending(null);
  }, []);

  useEffect(() => {
    autoResumeHandledErrorIdRef.current = null;
    autoResumeStreakRef.current = 0;
    cancelPendingAutoResume();
  }, [agent.key, cancelPendingAutoResume]);

  useEffect(() => () => cancelPendingAutoResume(), [cancelPendingAutoResume]);
  const [choiceScreen, setChoiceScreen] = useState<{ owner: string; lines: string[] } | null>(null);
  const [choiceRefreshNonce, setChoiceRefreshNonce] = useState(0);
  const [dismissedAskCallId, setDismissedAskCallId] = useState<string | null>(null);
  const [seenLiveMenuCallId, setSeenLiveMenuCallId] = useState<string | null>(null);
  const [submittedAskCallId, setSubmittedAskCallId] = useState<string | null>(null);
  const [subs, setSubs] = useState<SubSession[]>([]);
  const [subTrail, setSubTrail] = useState<SubSession[]>([]);
  const [activeChildSubs, setActiveChildSubs] = useState<SubSession[]>([]);
  const [subEvents, setSubEvents] = useState<ConvEvent[]>([]);
  const [shellRaw, setShellRaw] = useState("");
  const [agyVersion, setAgyVersion] = useState<string>();
  const [discoveredSlash, setDiscoveredSlash] = useState<SlashCommandItem[]>([]);
  const [slashCategory, setSlashCategory] = useState<"all" | SlashCategory>("all");
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const [text, setTextState] = useState(() => getComposerDraft(agent.key).text);
  const [attachments, setAttachmentsState] = useState<StagedAttachment[]>(() => getComposerDraft(agent.key).attachments);
  const draftKeyRef = useRef(agent.key);
  draftKeyRef.current = agent.key;

  const setText = useCallback((next: string | ((prev: string) => string)) => {
    setTextState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      setComposerDraftText(draftKeyRef.current, resolved);
      return resolved;
    });
  }, []);

  const setAttachments = useCallback((next: StagedAttachment[] | ((prev: StagedAttachment[]) => StagedAttachment[])) => {
    setAttachmentsState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      setComposerDraftAttachments(draftKeyRef.current, resolved);
      return resolved;
    });
  }, []);

  const [stashedDrafts, setStashedDrafts] = useState(() =>
    getStashedUnsentDrafts(agent.key, agent.sessionKey, Boolean(agent.exitedToShell || agent.isShell), agent.programPid),
  );
  useEffect(() => {
    const read = () => getStashedUnsentDrafts(agent.key, agent.sessionKey, Boolean(agent.exitedToShell || agent.isShell), agent.programPid);
    setStashedDrafts(read());
    return subscribeStashedUnsentDrafts(() => setStashedDrafts(read()));
  }, [agent.exitedToShell, agent.isShell, agent.key, agent.programPid, agent.sessionKey]);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const switchingModelRef = useRef(false);
  const [modelSwitchBadge, setModelSwitchBadge] = useState<{ status: ModelSwitchStatusCode; label: string } | null>(null);
  const modelSwitchBadgeTimerRef = useRef<number | null>(null);
  const showModelSwitchBadge = useCallback((status: ModelSwitchStatusCode, label: string) => {
    setModelSwitchBadge({ status, label });
    if (modelSwitchBadgeTimerRef.current !== null) window.clearTimeout(modelSwitchBadgeTimerRef.current);
    modelSwitchBadgeTimerRef.current = window.setTimeout(() => {
      modelSwitchBadgeTimerRef.current = null;
      setModelSwitchBadge(null);
    }, 6_000);
  }, []);
  useEffect(() => {
    setModelSwitchBadge(null);
    return () => {
      if (modelSwitchBadgeTimerRef.current !== null) {
        window.clearTimeout(modelSwitchBadgeTimerRef.current);
        modelSwitchBadgeTimerRef.current = null;
      }
    };
  }, [agent.key]);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [portalOrigin, setPortalOrigin] = useState<"launcher" | "pip" | null>(null);
  const [activePortalId, setActivePortalId] = useState<string | null>(null);
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindTarget, setRewindTarget] = useState<RewindTarget | null>(null);
  const [rewindInitialQuery, setRewindInitialQuery] = useState("");
  const [dismissingSubscreen, setDismissingSubscreen] = useState(false);
  const [subOptimisticNotices, setSubOptimisticNotices] = useState<SubagentOptimisticNotice[]>([]);
  const usageOverlayOwnerId = useId();
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageAnchorEl, setUsageAnchorEl] = useState<HTMLElement | null>(null);
  const [usageAnchorRect, setUsageAnchorRect] = useState<UsageAnchorRect | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const snapshot = useAgentUsageSnapshot(agent.key);
  const usageReport = agent.sessionKey && snapshot?.sessionKey && snapshot.sessionKey !== agent.sessionKey ? null : snapshot;
  const [usageError, setUsageError] = useState<string | null>(null);
  const usageOpenRef = useRef(usageOpen);
  usageOpenRef.current = usageOpen;
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findOpts, setFindOpts] = useState<PaneFindOptions>(DEFAULT_PANE_FIND_OPTIONS);
  const [findTarget, setFindTarget] = useState<ChatFindTarget>();
  const [findPageStatus, setFindPageStatus] = useState<string>();
  const [findRangeStatus, setFindRangeStatus] = useState<string>();
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const activeModeRef = useRef(activeMode);
  activeModeRef.current = activeMode;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const activeFindHighlightRef = useRef<{
    el: HTMLElement;
    identity: string;
    dispose: () => void;
    outline: string;
    outlineOffset: string;
    borderRadius: string;
    boxShadow: string;
    prevAttr: string | null;
  } | null>(null);
  const activeAgentKeyRef = useRef(agent.key);
  activeAgentKeyRef.current = agent.key;
  const [usageRequests] = useState(createUsageRequests);
  useEffect(() => {
    setUsageLoading(false);
    return usageRequests.reset;
  }, [agent.key, agent.sessionKey, usageRequests]);
  const usageTimerRef = useRef<{ key: string; id: number; targetAt: number } | null>(null);
  const usageWarmupTimerRef = useRef<number | null>(null);
  const usageWarmupRetriedKeyRef = useRef<string | null>(null);
  const [modelMenuMode, setModelMenuMode] = useState<"model" | "thinking" | null>(null);
  const [modelMenuOmpTab, setModelMenuOmpTab] = useState<"session" | "roles">("session");
  const hasReasoningEvents = useMemo(() => events.some((e) => e.kind === "reasoning"), [events]);
  const latestTranscriptModel = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!ev || ev.kind !== "assistant_message" || ev.partial || ev.truncated) continue;
      const safe = sanitizePlausibleModelId(ev.model);
      if (safe) return safe;
    }
    return undefined;
  }, [events]);
  const modelMeta = useAutoAgentModelMeta(agent, {
    hasReasoningEvents,
    thinkingLevel: agent.thinkingLevel,
    transcriptTurnModel: latestTranscriptModel,
    enabled: chatVisited && visible,
  });
  const effectiveThinkingLevels = useMemo(() => {
    if (agent.isShell || modelMeta.canSwitchThinking === false) {
      return [];
    }
    return modelMeta.thinkingLevels ?? [];
  }, [agent.isShell, modelMeta.canSwitchThinking, modelMeta.thinkingLevels]);
  const modelSwitchSeq = useRef(0), [modelSwitchRefresher] = useState(() => createPostSwitchModelRefresher()), modelMetaRefreshRef = useRef(modelMeta.refresh); modelMetaRefreshRef.current = modelMeta.refresh;
  useEffect(() => () => { modelSwitchSeq.current++; modelSwitchRefresher.clear(); }, [agent.key, agent.sessionKey, agent.programPid, modelSwitchRefresher]);
  const { applyOverride: applyModelMetaOverride, clearOverride: clearModelMetaOverride, syncFetched: syncModelMetaFetched } = modelMeta;
  const [btwTurnsByAgent, setBtwTurnsByAgent] = useState<Record<string, BtwTurn[]>>({});
  const dismissBtwTurn = useCallback((agentKey: string, turnId?: string) => {
    setBtwTurnsByAgent((prev) => {
      const list = prev[agentKey];
      if (!list?.length) return prev;
      if (!turnId) {
        const next = { ...prev };
        delete next[agentKey];
        return next;
      }
      const filtered = list.filter((t) => t.id !== turnId);
      if (filtered.length === 0) {
        const next = { ...prev };
        delete next[agentKey];
        return next;
      }
      return { ...prev, [agentKey]: filtered };
    });
  }, []);
  const [chipDismissedPrefix, setChipDismissedPrefix] = useState<string | null>(null);
  const promptHistoryStateRef = useRef<ComposerHistoryState>(INITIAL_COMPOSER_HISTORY_STATE);
  const resetPromptHistoryBrowse = useCallback(() => {
    promptHistoryStateRef.current = INITIAL_COMPOSER_HISTORY_STATE;
  }, []);
  const [composerComposing, setComposerComposing] = useState(false);
  const composerComposingRef = useRef(composerComposing);
  composerComposingRef.current = composerComposing;
  const pendingAttTokensRef = useRef<
    Array<{ tokens: string[]; insertRange?: ChatPasteInsertRange }>
  >([]);
  const composerPointerDownRef = useRef(false);
  const composerPointerSelectRef = useRef(false);
  const composerLastCaretRef = useRef<number | null>(null);
  const compHadChipRef = useRef<boolean | null>(null);
  const [pinBarState, setPinBarState] = useState<ChatRuntimePinBarState>({ visible: false, expanded: false });
  const handlePinBarStateChange = useCallback((next: ChatRuntimePinBarState) => {
    setPinBarState((prev) => (prev.visible === next.visible && prev.expanded === next.expanded ? prev : next));
  }, []);
  const btwTurns = btwTurnsByAgent[agent.key] ?? [];

  useEffect(() => {
    const draft = getComposerDraft(agent.key);
    pendingAttTokensRef.current = [];
    composerPointerDownRef.current = false;
    composerPointerSelectRef.current = false;
    composerLastCaretRef.current = null;
    setTextState(draft.text);
    setAttachmentsState(draft.attachments);
    setUsageOpen(false);
    setUsageAnchorEl(null);
    setUsageAnchorRect(null);
    setUsageError(null);
    setModelMenuMode(null);
    setModelMenuOmpTab("session");
    setChipDismissedPrefix(null);
    resetPromptHistoryBrowse();
  }, [agent.key, resetPromptHistoryBrowse]);

  useEffect(() => {
    resetPromptHistoryBrowse();
  }, [agent.key, agent.sessionKey, resetPromptHistoryBrowse]);

  useEffect(() => {
    return subscribeComposerDrafts(() => {
      const draft = getComposerDraft(agent.key);
      setTextState(draft.text);
      setAttachmentsState(draft.attachments);
    });
  }, [agent.key]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const panelRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const composerCardRef = useRef<HTMLDivElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);
  const effortBtnRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const initialPositionedRef = useRef(false);
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  const peerExpandAnchorRef = useRef<{ rowId: string; locked: boolean } | null>(null);
  const historyInputRef = useRef(false);
  const inFlightCursorRef = useRef<string | null>(null);
  const prevScrollTopRef = useRef(0);
  const autoFillCountRef = useRef(0);
  const streamLiveRef = useRef(false);
  const lastStreamEventAtRef = useRef(0);
  const chatPointerDownRef = useRef(false);
  const hostClockOffsetMsRef = useRef<number | undefined>(undefined);
  const hadOpenRef = useRef(false);
  const hasSubsRef = useRef(false);
  hasSubsRef.current = Boolean(agent.subagents || subs.length);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const subStreamRef = useRef<ReturnType<typeof startInlineSubagentStream> | null>(null);
  const sessionTrackRef = useRef<SessionOwner>({
    agentKey: agent.key,
    sessionKey: agent.sessionKey ?? null,
  });
  const eventsOwnerRef = useRef<SessionOwner>({
    agentKey: agent.key,
    sessionKey: agent.sessionKey ?? null,
  });
  const sessionEpochRef = useRef(0);
  const dragDepthRef = useRef(0);
  const attachmentsRef = useRef<StagedAttachment[]>([]);
  attachmentsRef.current = attachments;

  const overlayOpenCount = overlayStore.use((s) => (visible ? s.open : 0));
  const settingsOpen = shellStore.use((s) => (visible ? Boolean(s.settings) : false));
  const paletteOpen = shellStore.use((s) => (visible ? Boolean(s.palette) : false));
  const shellOverlayBlocksUsage = shellStore.use((s) =>
    usageOpen ? Boolean(s.palette || s.settings || s.browserHubOpen || s.recoveryOpen) : false,
  );
  const [unreadCount, setUnreadCount] = useState(0);
  const readingSessionRef = useRef<ChatReadingSession | null>(null);
  const readingModeRef = useRef<typeof chatDisplayMode | null>(null);
  const [chatDomHibernated, setChatDomHibernated] = useState(false);
  const [streamHibernated, setStreamHibernated] = useState(false);

  useLayoutEffect(() => {
    if (visible) {
      setChatDomHibernated(false);
      setStreamHibernated(false);
      setLoadOlderError(false);
      autoFillCountRef.current = 0;
    }
  }, [visible]);

  useEffect(() => {
    if (agent.status === "working") {
      setStreamHibernated(false);
    }
  }, [agent.status]);

  useEffect(() => {
    if (visible) return;
    // Keep actively working/blocked agents and normal-sized tabs DOM-warm (`.v3-tab-layer.is-hidden`
    // already suspends paint/layout via `content-visibility: hidden`), reclaiming only huge idle tabs after 5 minutes.
    const domTimer =
      agent.status !== "working" && agent.status !== "blocked"
        ? window.setTimeout(() => {
            if (visibleRef.current) return;
            const cur = eventsStateRef.current;
            if (cur.events.length <= CHAT_DOM_HIBERNATE_MIN_EVENTS) return;
            setChatDomHibernated(true);
            const sid = cur.sessionKey;
            if (cur.events.length <= 160 || !stickRef.current || !sid || eventsOwnerRef.current.sessionKey !== sid) return;
            const trimmed = sliceTailAtPosBoundary(cur.events, 120);
            const nextOlderPos = typeof trimmed[0]?.pos === "string" ? trimmed[0].pos.trim() : "";
            if (trimmed.length >= cur.events.length || !nextOlderPos) return;
            setEventsState((prev) => {
              if (prev.sessionKey !== sid || prev.events.length <= 160) return prev;
              const sliced = sliceTailAtPosBoundary(prev.events, 120);
              if (sliced.length >= prev.events.length || !(typeof sliced[0]?.pos === "string" && sliced[0].pos.trim())) return prev;
              return { ...prev, events: sliced };
            });
            setOlderCursor((prev) => (eventsOwnerRef.current.sessionKey === sid ? nextOlderPos : prev));
          }, CHAT_DOM_HIBERNATE_IDLE_MS)
        : undefined;
    const streamTimer =
      agent.status !== "working" && agent.status !== "blocked"
        ? window.setTimeout(() => {
            if (!visibleRef.current) setStreamHibernated(true);
          }, STREAM_HIBERNATE_IDLE_MS)
        : undefined;
    return () => {
      if (domTimer !== undefined) window.clearTimeout(domTimer);
      if (streamTimer !== undefined) window.clearTimeout(streamTimer);
    };
  }, [agent.status, visible]);

  const [winFocused, setWinFocused] = useState(
    () => typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus()),
  );
  useEffect(() => {
    if (!visible) return;
    const sync = () => {
      setWinFocused(typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus()));
    };
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [visible]);

  const { queued, outgoing, pendingSwitch, captured, injectedTerminalTexts } = useAgentChatQueue(agent.key);
  const activeSub = subTrail[subTrail.length - 1] ?? null;
  const isPlainShellChat = Boolean(agent.isShell && !agent.sessionKey && !activeSub);

  useEffect(() => {
    if (activeMode !== "chat" || !visible || (outgoing.length === 0 && !sending)) return;
    setNowTick(Date.now());
    return subscribeSecondTick((ts) => setNowTick(ts));
  }, [activeMode, outgoing.length, sending, visible]);

  const sessionStreamPaused = !chatVisited || streamHibernated;
  const [sessionEnded, setSessionEnded] = useState(false);
  const [sessionStreamNonce, setSessionStreamNonce] = useState(0);
  const [bindAttemptNonce, setBindAttemptNonce] = useState(0);
  const notFoundStreamDropRef = useRef(false);
  const cachedFoldedRef = useRef<ChatRow[]>([]);
  const foldCacheRef = useRef<IncrementalFoldCache | null>(null);
  const foldInputRef = useRef<ConvEvent[] | null>(null);
  const bubbleKeysRef = useRef<SendKeys | null>(null);
  const cachedSegmentsRef = useRef<ThreadSegment[]>([]);

  const resetSessionViewState = useCallback(
    (opts?: { resetShellAndSlash?: boolean; clearAgentTransientState?: boolean; preserveOutgoing?: boolean }) => {
      eventsLenRef.current = 0;
      cachedFoldedRef.current = [];
      foldCacheRef.current = null;
      foldInputRef.current = null;
      bubbleKeysRef.current = null;
      cachedSegmentsRef.current = [];
      setEventsState({ sessionKey: eventsOwnerRef.current.sessionKey ?? null, events: [] });
      setOlderCursor(null); setLoadingOlder(false); setLoadOlderError(false); setHasLoadedOlder(false);
      setSessionEventsError(null); setSubEventsError(null); clearColdRetryTimer();
      goneSessionRef.current = null;
      eventsRetryGuardRef.current.invalidate(); setRetryingEvents(false);
      setChoiceScreen(null); setSubs([]); setSubTrail([]); setActiveChildSubs([]); setSubEvents([]);
      if (opts?.clearAgentTransientState) {
        clearAgentChatQueueState(activeAgentKeyRef.current, { preserveOutgoing: opts.preserveOutgoing });
        dismissBtwTurn(activeAgentKeyRef.current);
      }
      clearClientFallbackTodoList(activeAgentKeyRef.current);
      if (opts?.resetShellAndSlash !== false) {
        setShellRaw("");
        setDiscoveredSlash([]);
        setSlashDismissedFor(null);
      }
      stickRef.current = true;
      initialPositionedRef.current = false;
      readingAnchorRef.current = null;
      historyInputRef.current = false;
      inFlightCursorRef.current = null;
      prevScrollTopRef.current = 0;
      autoFillCountRef.current = 0;
      setAtBottom(true);
      setUnreadCount(0);
    },
    [dismissBtwTurn],
  );

  const filterByClearBoundary = useCallback((list: ConvEvent[]): ConvEvent[] => {
    const boundary = clearBoundaryTsRef.current;
    if (!boundary || list.length === 0) return list;
    return list.filter((ev) => !(ev.ts > 0 && ev.ts <= boundary));
  }, []);

  const performCleanSessionReset = useCallback(
    (opts: {
      agentKey?: string;
      command?: string;
      boundaryTs?: number;
      nextSessionKey?: string | null;
      notice?: string;
      program?: string | null;
    }) => {
      const targetAgentKey = opts.agentKey ?? activeAgentKeyRef.current;
      if (targetAgentKey !== activeAgentKeyRef.current) return;
      readingSessionRef.current?.forget();
      const boundaryTs = opts.boundaryTs ?? Date.now();
      const prevSessionKey = eventsOwnerRef.current.sessionKey;
      const nextSessionKey = opts.nextSessionKey !== undefined ? opts.nextSessionKey : prevSessionKey;
      const prog = opts.program !== undefined ? opts.program : sessionTrackRef.current.program;
      activeMergerRef.current?.reset();
      invalidateCachedSession(targetAgentKey);
      sessionEpochRef.current += 1;
      hydratedFromSwrRef.current = false;
      clearBoundaryTsRef.current =
        nextSessionKey && nextSessionKey !== prevSessionKey ? 0 : boundaryTs;
      const nextOwner: SessionOwner = {
        agentKey: targetAgentKey,
        sessionKey: nextSessionKey ?? null,
        ...(prog ? { program: prog } : {}),
      };
      sessionTrackRef.current = nextOwner;
      eventsOwnerRef.current = nextOwner;
      resetSessionViewState({ resetShellAndSlash: false, clearAgentTransientState: true });
      setSessionEnded(false);
      setSessionClearedNotice({
        command: opts.command,
        ts: boundaryTs,
        text: opts.notice || "已清空上下文，开启新对话",
      });
    },
    [resetSessionViewState],
  );

  const handleSessionReplace = useCallback(
    (
      targetAgentKey: string,
      nextSessionKey: string | null,
      nextEvents: ConvEvent[],
      reason?: "clear" | "rotate" | "reset" | "rewind" | "truncate",
      programHint?: string | null,
      pagination?: { more?: boolean; nextBefore?: string | null },
    ) => {
      if (targetAgentKey !== activeAgentKeyRef.current) return;
      activeMergerRef.current?.reset();
      invalidateCachedSession(targetAgentKey);
      sessionEpochRef.current += 1;
      const replaceEpoch = sessionEpochRef.current;
      hydratedFromSwrRef.current = false;
      clearBoundaryTsRef.current = 0;
      const prog = programHint !== undefined ? programHint : sessionTrackRef.current.program;
      const nextOwner: SessionOwner = {
        agentKey: targetAgentKey,
        sessionKey: nextSessionKey,
        ...(prog ? { program: prog } : {}),
      };
      sessionTrackRef.current = nextOwner;
      eventsOwnerRef.current = nextOwner;
      const merged = nextEvents.length ? mergeConvEvents([], nextEvents) : [];
      const pagePlan = computeSessionReplacePagination({
        reason,
        events: merged,
        more: pagination?.more,
        nextBefore: pagination?.nextBefore,
      });
      resetSessionViewState({
        resetShellAndSlash: false,
        clearAgentTransientState: reason === "clear" || reason === "reset" || reason === "rotate",
        preserveOutgoing: reason === "rotate",
      });
      if (merged.length > 0) {
        eventsLenRef.current = merged.length;
        setEventsState({ sessionKey: nextSessionKey, events: merged });
      }
      if (pagePlan.olderCursor) {
        setOlderCursor(pagePlan.olderCursor);
      }
      setSessionEnded(false);
      if (reason === "clear" || reason === "reset") {
        setSessionClearedNotice({
          ts: Date.now(),
          text: "已清空上下文，开启新对话",
        });
      } else if (merged.length > 0) {
        setSessionClearedNotice(null);
      }
      if (pagePlan.shouldBackfill && nextSessionKey) {
        void rpcCall(agent.deviceId, "session.events", { agent: targetAgentKey, limit: 200 })
          .then((res) => {
            if (replaceEpoch !== sessionEpochRef.current) return;
            const verdict = reconcileSessionEventsBatch({
              kind: "initial", prevEvents: [], owner: eventsOwnerRef.current, track: sessionTrackRef.current,
              requestAgentKey: targetAgentKey, requestSessionKey: nextSessionKey,
              responseSessionKey: res.sessionKey, responseEvents: res.events, more: res.more, nextBefore: res.nextBefore,
            });
            if (verdict.action === "discard") return;
            eventsOwnerRef.current = verdict.nextOwner;
            if (verdict.olderCursor !== undefined) setOlderCursor(verdict.olderCursor);
            const filtered = filterByClearBoundary(res.events);
            if (filtered.length > 0) {
              setEventsState(prev => advanceChatThread(prev, verdict.nextOwner.sessionKey, filtered));
            }
          })
          .catch((err) => {
            if (replaceEpoch !== sessionEpochRef.current || activeAgentKeyRef.current !== targetAgentKey) return;
            if (isSessionEventsGoneError(err)) { goneSessionRef.current = `${targetAgentKey}\0${nextSessionKey}`; invalidateCachedSession(targetAgentKey, nextSessionKey); }
            if (eventsLenRef.current === 0) setSessionEventsError(parseSessionEventsError(err));
          });
      }
    },
    [agent.deviceId, filterByClearBoundary, resetSessionViewState],
  );

  const applySessionEventsResponse = useCallback(
    (
      kind: Exclude<SessionEventsBatchKind, "older">,
      reqAgentKey: string,
      reqSessionKey: string | null | undefined,
      res: { sessionKey?: string | null; events: ConvEvent[]; more?: boolean; nextBefore?: string | null; delta?: boolean; unchanged?: boolean },
      opts?: { forceReplace?: boolean; merger?: BufferedEventMerger; reqEpoch?: number },
    ) => {
      if (opts?.reqEpoch !== undefined && opts.reqEpoch < sessionEpochRef.current) return;
      const isDelta = res.delta === true;
      const verdict = reconcileSessionEventsBatch({
        kind,
        prevEvents: [],
        owner: eventsOwnerRef.current,
        track: sessionTrackRef.current,
        requestAgentKey: reqAgentKey,
        requestSessionKey: reqSessionKey,
        responseSessionKey: res.sessionKey,
        responseEvents: res.events,
        more: res.more,
        nextBefore: res.nextBefore,
        forceReplace: isDelta ? false : opts?.forceReplace,
      });
      if (verdict.action === "discard") return;
      eventsOwnerRef.current = verdict.nextOwner;
      if (verdict.sessionChanged || (!sessionTrackRef.current.sessionKey && verdict.nextOwner.sessionKey)) {
        sessionTrackRef.current = verdict.nextOwner;
      }
      if (verdict.sessionChanged) {
        clearBoundaryTsRef.current = 0;
        sessionEpochRef.current += 1;
        activeMergerRef.current?.reset();
        resetSessionViewState({
          resetShellAndSlash: false,
          clearAgentTransientState: true,
          preserveOutgoing: true,
        });
      }
      const filteredEvents = verdict.sessionChanged ? res.events : filterByClearBoundary(res.events);
      if (isDelta && !verdict.sessionChanged && res.unchanged === true && filteredEvents.length === 0) {
        hydratedFromSwrRef.current = false;
        goneSessionRef.current = null;
        setSessionEventsError(null);
        opts?.merger?.onInitialReady();
        return;
      }
      const responseCooldown = filteredEvents.length === 0 ? extractResponseCooldownFailure(res) : null;
      if (!responseCooldown) goneSessionRef.current = null;
      setSessionEventsError(responseCooldown && eventsLenRef.current === 0 ? responseCooldown : null);
      if (kind === "initial") {
        hydratedFromSwrRef.current = false;
        if (!isDelta && filteredEvents.length === 0 && verdict.nextOwner.sessionKey) {
          invalidateCachedSession(reqAgentKey, verdict.nextOwner.sessionKey);
        }
      }
      if (verdict.olderCursor !== undefined && !isDelta) {
        setOlderCursor(verdict.olderCursor);
      }
      if (opts?.merger) {
        opts.merger.onInitialPage(filteredEvents, {
          replace: !isDelta && verdict.action === "replace",
          sessionKey: verdict.nextOwner.sessionKey,
          clearBoundaryTs: clearBoundaryTsRef.current,
        });
      } else {
        const mode = !isDelta && verdict.action === "replace" ? "page" : "merge";
        setEventsState(prev => advanceChatThread(prev, verdict.nextOwner.sessionKey, filteredEvents, mode));
      }
    },
    [filterByClearBoundary, resetSessionViewState],
  );

  const handleSessionEventsFailure = useCallback((err: unknown, targetAgentKey: string, targetSessionKey: string | null | undefined, reqEpoch: number) => {
    if (reqEpoch !== sessionEpochRef.current || activeAgentKeyRef.current !== targetAgentKey) return false;
    const gone = isSessionEventsGoneError(err);
    if (gone) {
      if (targetSessionKey) { goneSessionRef.current = `${targetAgentKey}\0${targetSessionKey}`; invalidateCachedSession(targetAgentKey, targetSessionKey); }
      else invalidateCachedSession(targetAgentKey);
      if (hydratedFromSwrRef.current) {
        hydratedFromSwrRef.current = false; eventsLenRef.current = 0;
        setEventsState({ sessionKey: targetSessionKey ?? null, events: [] }); setOlderCursor(null);
      }
    }
    if (eventsLenRef.current === 0) setSessionEventsError(parseSessionEventsError(err));
    return gone;
  }, []);

  // Dormant sessions preserve their full history natively and auto-wake seamlessly when opened or messaged.
  // Force Chat UI on first open of a dormant non-shell agent so conversation history + editable composer are
  // immediately visible and preserved even after `dormant` flips from true -> false.
  const isDormantAgent = Boolean((agent as Agent & { dormant?: boolean }).dormant);
  const [wakingDormant, setWakingDormant] = useState(false);
  const wakeSentForRef = useRef<string | null>(null);
  const dormantChatSelectedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isDormantAgent) {
      wakeSentForRef.current = null;
      dormantChatSelectedForRef.current = null;
      setWakingDormant(false);
      return;
    }
    if (!visible || activeSub) return;
    if (!agent.isShell && dormantChatSelectedForRef.current !== agent.key) {
      dormantChatSelectedForRef.current = agent.key;
      if (activeMode !== "chat") {
        setTab("chat");
        onModeChange?.("chat");
      }
    }
    if (!hostOnline) return;
    if (wakeSentForRef.current === agent.key) return;
    wakeSentForRef.current = agent.key;
    setWakingDormant(true);
    let alive = true;
    void (rpcCall as (to: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>)(
      agent.deviceId,
      "session.wake",
      { agent: agent.key, reason: "activate" },
      30_000,
    )
      .catch(() => {
        if (alive) wakeSentForRef.current = null;
      })
      .finally(() => {
        if (alive) setWakingDormant(false);
      });
    return () => {
      alive = false;
    };
  }, [activeMode, activeSub, agent.deviceId, agent.isShell, agent.key, hostOnline, isDormantAgent, onModeChange, visible]);

  // What runs in the terminal: when it changes, the chat shows the new program's conversation only.
  const exitedToShell = !isDormantAgent && Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const rawProgram = agentProgram(agent);
  const program = exitedToShell ? "shell" : rawProgram;
  useEffect(() => {
    const sameAgent = sessionTrackRef.current.agentKey === agent.key;
    const prevSessionBefore = sessionTrackRef.current.sessionKey ?? eventsOwnerRef.current.sessionKey;
    const transition = resolveSessionTrackTransition(
      sessionTrackRef.current,
      eventsOwnerRef.current,
      agent.key,
      agent.sessionKey,
      program,
    );
    const sessionSwitched = transition.switched;
    sessionTrackRef.current = transition.nextTrack;
    eventsOwnerRef.current = transition.nextOwner;
    if (sessionSwitched) {
      sessionEpochRef.current += 1;
      if (!sameAgent) {
        clearBoundaryTsRef.current = 0;
        setSessionClearedNotice(null);
        lastSessionClearedAtRef.current = agent.sessionClearedAt;
      } else if (agent.sessionKey && agent.sessionKey !== prevSessionBefore) {
        clearBoundaryTsRef.current = 0;
      }
      const preserveOutgoing =
        sameAgent && !exitedToShell && program !== "shell" && Boolean(transition.nextOwner.sessionKey);
      resetSessionViewState({
        clearAgentTransientState: sameAgent,
        preserveOutgoing,
      });
      const swrHit = getCachedSessionEvents(agent.key, agent.sessionKey);
      if (swrHit && swrHit.events.length > 0) {
        hydratedFromSwrRef.current = true;
        eventsLenRef.current = swrHit.events.length;
        setEventsState(seedChatThread(agent.sessionKey ?? null, swrHit.events));
        setOlderCursor(swrHit.olderCursor);
      } else {
        hydratedFromSwrRef.current = false;
      }
      const recentClear =
        sameAgent && !exitedToShell && clearBoundaryTsRef.current > 0 && Date.now() - clearBoundaryTsRef.current < 15_000;
      if (sameAgent && prevSessionBefore && !agent.sessionKey && (exitedToShell || program === "shell" || program === null)) {
        setSessionEnded(!recentClear);
      } else if (agent.sessionKey) {
        setSessionEnded(false);
      } else if (!sameAgent) {
        setSessionEnded(exitedToShell && !agent.sessionKey);
      }
    } else if (agent.sessionKey) {
      setSessionEnded(false);
    } else if (exitedToShell) {
      setSessionEnded(true);
    }
    setBindFailed(false);
    setSessionEventsError(null);
    eventsRetryGuardRef.current.invalidate();
    setRetryingEvents(false);
    if (sessionStreamPaused) {
      setChatInitialLoading(false);
      setChatBindingSession(false);
      return;
    }
    let alive = true;
    streamLiveRef.current = false;
    hadOpenRef.current = false;

    const currentSwrHit = agent.sessionKey ? getCachedSessionEvents(agent.key, agent.sessionKey) : null;
    const loadPlan = resolveChatLoadPlan({
      sessionStreamPaused,
      isShell: Boolean(agent.isShell),
      exitedToShell,
      sessionKey: agent.sessionKey,
      hostSources,
      hasCachedEvents: Boolean(currentSwrHit && currentSwrHit.events.length > 0),
      currentEventsLen: eventsLenRef.current,
    });
    if (loadPlan.hydrateFromCache && currentSwrHit && currentSwrHit.events.length > 0) {
      // Crucial fast path: on first `Terminal -> ChatUI` flip, `sessionSwitched` is false because
      // `sessionTrackRef` initialized while in Terminal mode — still hydrate synchronously on Frame 0 (<1ms).
      hydratedFromSwrRef.current = true;
      eventsLenRef.current = currentSwrHit.events.length;
      setEventsState(seedChatThread(agent.sessionKey ?? null, currentSwrHit.events));
      setOlderCursor(currentSwrHit.olderCursor);
    }

    if (!agent.sessionKey) {
      setChatInitialLoading(false);
      if (!exitedToShell && !agent.isShell) {
        setSessionEnded(false);
      }
      if (!loadPlan.triggerOnDemandBind) {
        setChatBindingSession(false);
        return;
      }
      // On-demand session bind: never sit blank for 10–20s waiting for a periodic hostd snapshot.
      // Calling `session.events` immediately invokes hostd's `sessionOf()` refresh & bind.
      setChatBindingSession(true);
      let retryIdx = 0;
      let retryTimer: number | null = null;
      const probeBind = async () => {
        if (!alive) return;
        const bindEpoch = sessionEpochRef.current;
        let lastBindErr: unknown = null;
        const res = await rpcCall(agent.deviceId, "session.events", { agent: agent.key, limit: 200 }, ON_DEMAND_BIND_RPC_TIMEOUT_MS)
          .catch((err) => { lastBindErr = err; return null; });
        if (!alive) return;
        if (bindEpoch !== sessionEpochRef.current) {
          scheduleSlowBackgroundBind();
          return;
        }
        if (res?.sessionKey) {
          // A cold request did not name a session. Passing the returned key as the request key
          // would make the stale-response guard reject the first page after every successful bind.
          applySessionEventsResponse("initial", agent.key, agent.sessionKey, res, {
            forceReplace: eventsLenRef.current === 0,
            reqEpoch: bindEpoch,
          });
          setChatBindingSession(false);
          setBindFailed(false);
          setSessionEnded(false);
          return;
        }
        const cooldownFailure = lastBindErr && isUnifloEventsCooldownError(lastBindErr)
          ? parseSessionEventsError(lastBindErr)
          : extractResponseCooldownFailure(res);
        if (cooldownFailure) {
          setChatBindingSession(false);
          if (eventsLenRef.current === 0) setSessionEventsError(cooldownFailure);
          scheduleSlowBackgroundBind();
          return;
        }
        const waitMs = ON_DEMAND_BIND_RETRY_DELAYS_MS[retryIdx];
        if (waitMs !== undefined) {
          retryIdx++;
          retryTimer = window.setTimeout(probeBind, waitMs);
        } else {
          setChatBindingSession(false);
          setBindFailed(res === null);
          if (eventsLenRef.current === 0) setSessionEventsError(lastBindErr ? parseSessionEventsError(lastBindErr) : null);
          scheduleSlowBackgroundBind();
        }
      };
      function scheduleSlowBackgroundBind() {
        retryTimer = window.setTimeout(() => {
          if (!alive) return;
          if (!visibleRef.current || (typeof document !== "undefined" && document.visibilityState !== "visible")) {
            scheduleSlowBackgroundBind();
            return;
          }
          probeBind();
        }, BACKGROUND_BIND_INTERVAL_MS);
      }
      void probeBind();
      return () => {
        alive = false;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
      };
    }

    setChatBindingSession(false);
    notFoundStreamDropRef.current = false;
    const merger = createBufferedEventMerger((batch, options) => {
      if (!alive) return;
      const filtered = filterByClearBoundary(batch);
      const ownerSession = eventsOwnerRef.current.sessionKey ?? agent.sessionKey ?? null;
      setEventsState(prev => advanceChatThread(prev, ownerSession, filtered, options?.replace ? "page" : "merge"));
    });
    activeMergerRef.current = merger;
    if (!sessionSwitched && eventsLenRef.current > 0) {
      merger.onInitialReady();
    }

    clearColdRetryTimer();
    const initialEpoch = sessionEpochRef.current;
    const coldGen = coldRetryGenRef.current;
    if (eventsLenRef.current === 0) setChatInitialLoading(true);
    const fetchOpts = resolveInitialSessionFetchOptions({ sessionSwitched, hydratedFromSwr: hydratedFromSwrRef.current, cachedEventCount: eventsLenRef.current });
    const fetchInitialEvents = (attempt: number) => {
      if (!alive || coldGen !== coldRetryGenRef.current) return;
      const initialDelta = !sessionSwitched && !fetchOpts.forceReplace ? extractSessionDeltaAnchor(eventsStateRef.current.events, eventsOwnerRef.current.sessionKey ?? agent.sessionKey, attempt > 0 ? Math.min(fetchOpts.limit, 80) : fetchOpts.limit) : {};
      void rpcCall(agent.deviceId, "session.events", { agent: agent.key, ...initialDelta, limit: attempt > 0 ? Math.min(fetchOpts.limit, 80) : fetchOpts.limit })
        .then((res) => {
          if (!alive || coldGen !== coldRetryGenRef.current) return;
          clearColdRetryTimer();
          applySessionEventsResponse("initial", agent.key, agent.sessionKey, res, { forceReplace: fetchOpts.forceReplace, merger, reqEpoch: initialEpoch });
          setChatInitialLoading(false);
        })
        .catch((err) => {
          if (!alive || coldGen !== coldRetryGenRef.current) return;
          merger.onInitialReady();
          if (initialEpoch !== sessionEpochRef.current) { clearColdRetryTimer(); setChatInitialLoading(false); return; }
          if (isSessionEventsGoneError(err)) { handleSessionEventsFailure(err, agent.key, agent.sessionKey, initialEpoch); clearColdRetryTimer(); setChatInitialLoading(false); return; }
          if (eventsLenRef.current > 0) { clearColdRetryTimer(); setChatInitialLoading(false); return; }
          setChatInitialLoading(false);
          const nextDelay = isTransientColdStartEventsError(err) ? computeColdStartEventsRetryDelayMs(attempt) : null;
          if (nextDelay !== null) {
            setColdAutoRetrying(true);
            coldRetryTimerRef.current = window.setTimeout(() => {
              coldRetryTimerRef.current = null;
              if (alive && coldGen === coldRetryGenRef.current && initialEpoch === sessionEpochRef.current && eventsLenRef.current === 0) fetchInitialEvents(attempt + 1);
            }, nextDelay);
          } else {
            clearColdRetryTimer(); setSessionEventsError(parseSessionEventsError(err));
          }
        });
    };
    fetchInitialEvents(0);

    const trackHostClockSample = (ev: unknown) => {
      const evAt = (ev as { at?: unknown }).at;
      if (typeof evAt === "number" && Number.isFinite(evAt) && evAt > 0) {
        const sample = Date.now() - evAt;
        hostClockOffsetMsRef.current =
          hostClockOffsetMsRef.current === undefined
            ? sample
            : Math.round(hostClockOffsetMsRef.current * 0.7 + sample * 0.3);
      }
    };
    const unsubSession = subscribeStream(
      agent.deviceId,
      "session",
      { agent: agent.key },
      (ev) => {
        if (!alive || !ev) return;
        lastStreamEventAtRef.current = Date.now();
        trackHostClockSample(ev);
        if (ev.kind === "session_cleared") {
          performCleanSessionReset({
            agentKey: agent.key,
            command: ev.command,
            boundaryTs: ev.ts || Date.now(),
            nextSessionKey: ev.nextSessionKey ?? null,
            program,
          });
          return;
        }
        if (ev.kind === "session_replace") {
          handleSessionReplace(agent.key, ev.sessionKey ?? null, (ev.events ?? []) as ConvEvent[], ev.reason, program, {
            more: ev.more,
            nextBefore: ev.nextBefore,
          });
          return;
        }
        if ((ev.kind === "session" || ev.kind === "session_event") && ev.event) {
          const ce = ev.event as ConvEvent;
          if (clearBoundaryTsRef.current > 0 && ce.ts > 0 && ce.ts <= clearBoundaryTsRef.current) return;
          clearColdRetryTimer(false); setSessionEventsError(null);
          merger.onStreamEvent(ce);
        }
      },
      (st) => {
        if (!alive) return;
        if (st?.code === "not_found") {
          streamLiveRef.current = false;
          const recentClear = !exitedToShell && clearBoundaryTsRef.current > 0 && Date.now() - clearBoundaryTsRef.current < 15_000;
          const nfVerdict = resolveSessionNotFoundVerdict({ exitedToShell, isShell: Boolean(agent.isShell), renderedEventsCount: eventsLenRef.current, recentClear });
          setSessionEnded(nfVerdict.setSessionEnded);
          if (!nfVerdict.shouldWipeSession) { notFoundStreamDropRef.current = true; if (nfVerdict.showBindingHint) setChatBindingSession(true); return; }
          merger.reset();
          resetSessionViewState({ resetShellAndSlash: false, clearAgentTransientState: true });
          invalidateCachedSession(agent.key, agent.sessionKey);
          const nextBlank: SessionOwner = { agentKey: agent.key, sessionKey: null, ...(program ? { program } : {}) };
          sessionTrackRef.current = nextBlank; eventsOwnerRef.current = nextBlank; sessionEpochRef.current += 1;
          return;
        }
        if (st?.kind === "live") {
          const reopened = hadOpenRef.current && !streamLiveRef.current;
          hadOpenRef.current = true;
          streamLiveRef.current = true;
          notFoundStreamDropRef.current = false;
          setChatBindingSession(false);
          setSessionEnded(false);
          const openedSessionKey =
            typeof st.result?.sessionKey === "string" && st.result.sessionKey.trim()
              ? st.result.sessionKey.trim()
              : null;
          const openedDifferentSession = Boolean(
            openedSessionKey &&
              eventsOwnerRef.current.sessionKey &&
              openedSessionKey !== eventsOwnerRef.current.sessionKey,
          );
          if (reopened || openedDifferentSession) {
            const reopenEpoch = sessionEpochRef.current;
            const reopenDelta = !openedDifferentSession ? extractSessionDeltaAnchor(eventsStateRef.current.events, eventsOwnerRef.current.sessionKey ?? agent.sessionKey, 120) : {};
            void rpcCall(agent.deviceId, "session.events", { agent: agent.key, ...reopenDelta, limit: 120 })
              .then((res) => { if (alive) applySessionEventsResponse("reopened", agent.key, agent.sessionKey, res, { reqEpoch: reopenEpoch }); })
              .catch((err) => { if (alive) handleSessionEventsFailure(err, agent.key, agent.sessionKey, reopenEpoch); });
          }
        } else {
          streamLiveRef.current = false;
        }
      },
    );

    return () => { alive = false; clearColdRetryTimer(); if (activeMergerRef.current === merger) activeMergerRef.current = null; merger.dispose(); unsubSession(); };
  }, [agent.deviceId, agent.isShell, agent.key, agent.sessionClearedAt, agent.sessionKey, applySessionEventsResponse, bindAttemptNonce, exitedToShell, filterByClearBoundary, handleSessionEventsFailure, handleSessionReplace, hostHasUniflo, hostSources, performCleanSessionReset, program, resetSessionViewState, sessionStreamNonce, sessionStreamPaused]);

  // Only run periodic session/children fallback polling while this pane is actually visible
  // so hidden kept-alive tabs hold zero active intervals.
  useEffect(() => {
    if (!visible || sessionStreamPaused || !agent.sessionKey) return;
    let alive = true;
    let pollTick = 0;
    const pollTimer = window.setInterval(() => {
      if (!alive || !visibleRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      pollTick += 1;
      // Subagent changes already trigger event-driven refreshes via agent.subagents/subagentsWorking;
      // keep periodic catch-up light (9s when live/active, 30s fallback) instead of hammering every 3s.
      const childrenStride = streamLiveRef.current ? 5 : 3;
      if (hasSubsRef.current && pollTick % childrenStride === 0) {
        void rpcCall(agent.deviceId, "session.children", { agent: agent.key })
          .then((res) => {
            if (alive) setSubs(res.sessions);
          })
          .catch(() => {});
      }
      const CHAT_WORKING_STREAM_STALL_POLL_MS = 6_000;
      const workingStreamStalled =
        agent.status === "working" &&
        Date.now() - lastStreamEventAtRef.current >= CHAT_WORKING_STREAM_STALL_POLL_MS;
      if ((streamLiveRef.current && !workingStreamStalled) || !agent.sessionKey) return;
      if (workingStreamStalled) {
        lastStreamEventAtRef.current = Date.now();
      }
      const pollEpoch = sessionEpochRef.current;
      const pollDelta = extractSessionDeltaAnchor(eventsStateRef.current.events, eventsOwnerRef.current.sessionKey ?? agent.sessionKey, 80);
      void rpcCall(agent.deviceId, "session.events", { agent: agent.key, ...pollDelta, limit: 80 })
        .then((res) => {
          if (alive) {
            if (res?.sessionKey) {
              setChatBindingSession(false);
              setSessionEnded(false);
              if (notFoundStreamDropRef.current) {
                notFoundStreamDropRef.current = false;
                setSessionStreamNonce((n) => n + 1);
              }
            }
            applySessionEventsResponse("poll", agent.key, agent.sessionKey, res, {
              reqEpoch: pollEpoch,
            });
          }
        })
        .catch((err) => { if (alive) handleSessionEventsFailure(err, agent.key, agent.sessionKey, pollEpoch); });
    }, 3_000);
    return () => { alive = false; window.clearInterval(pollTimer); };
  }, [agent.deviceId, agent.key, agent.sessionKey, agent.status, applySessionEventsResponse, handleSessionEventsFailure, sessionStreamPaused, visible]);

  // Sync ChatUI when `/clear` or `/new` runs from Terminal or Mobile and hostd bumps `agent.sessionClearedAt`.
  useEffect(() => {
    const prev = lastSessionClearedAtRef.current;
    const next = agent.sessionClearedAt;
    lastSessionClearedAtRef.current = next;
    if (typeof next === "number" && next > 0 && (prev === undefined || next > prev)) {
      performCleanSessionReset({
        agentKey: agent.key,
        boundaryTs: next,
        nextSessionKey: agent.sessionKey ?? null,
        program,
      });
    }
  }, [agent.key, agent.sessionClearedAt, agent.sessionKey, performCleanSessionReset, program]);

  // Sync ChatUI immediately when chatQueue's terminal.send returns a commandEffect (e.g. queued `/clear`).
  useEffect(() => {
    return subscribeCommandEffect((agentKey, effect) => {
      if (agentKey !== activeAgentKeyRef.current) return;
      if (effect.kind === "session_cleared" || effect.kind === "session_rotated") {
        performCleanSessionReset({
          agentKey,
          command: effect.command,
          boundaryTs: effect.boundaryTs || Date.now(),
          nextSessionKey: effect.nextSessionKey ?? null,
          notice: effect.notice,
          program,
        });
      }
    });
  }, [performCleanSessionReset, program]);

  // Keep bounded LRU SWR cache hot so reopening or switching back to this ChatUI renders on Frame 0,
  // and publish real conversation message signals to the Swarm Hive Mesh visualization.
  useEffect(() => {
    const ownerSession = eventsOwnerRef.current.sessionKey ?? agent.sessionKey;
    if (eventsOwnerRef.current.agentKey !== agent.key) return;
    if (!ownerSession || eventsState.sessionKey === ownerSession) {
      setSwarmMessageSignals(agent.key, eventsState.events);
    }
    if (!ownerSession || eventsState.events.length === 0) return;
    if (eventsState.sessionKey !== ownerSession || goneSessionRef.current === `${agent.key}\0${ownerSession}`) return;
    setCachedSessionEvents(agent.key, ownerSession, eventsState.events, olderCursor);
  }, [agent.key, agent.sessionKey, eventsState, olderCursor]);

  const lastSeenMarkRef = useRef<string | null>(null);
  const inFlightSeenMarkRef = useRef<string | null>(null);
  const wasVisibleForSeenRef = useRef(false);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  // Every visibly rendered pane (including sibling split panes in the active tab) is actively viewed,
  // except when the whole workbench is hidden behind assistant mode.
  const isActivelyViewed = visible && workbenchMode !== "assistant";
  // Viewing a finished ("done") session at ANY scroll offset acknowledges it — do not require `atBottom`.
  const canMarkSeen = canMarkAgentSeenWhenActive({
    visible: isActivelyViewed,
    workbenchMode,
    overlayOpenCount,
    settingsOpen,
    paletteOpen,
    winFocused,
  });
  useEffect(() => {
    const justBecameViewed = canMarkSeen && !wasVisibleForSeenRef.current;
    wasVisibleForSeenRef.current = canMarkSeen;
    if (!canMarkSeen || agent.status !== "done") {
      if (agent.status !== "done") lastSeenMarkRef.current = null;
      return;
    }
    const mark = `${agent.key}:${agent.turn ?? ""}`;
    if (inFlightSeenMarkRef.current === mark) return;
    if (lastSeenMarkRef.current === mark && !justBecameViewed) return;
    const expectedTurn = agent.turn;
    const timer = window.setTimeout(() => {
      if (inFlightSeenMarkRef.current === mark) return;
      if (lastSeenMarkRef.current === mark && !justBecameViewed) return;
      lastSeenMarkRef.current = mark;
      inFlightSeenMarkRef.current = mark;
      const didOptimisticFlip = optimisticallyMarkAgentSeenInLiveStore(
        agent.deviceId,
        agent.key,
        expectedTurn,
      );
      void rpcCall(agent.deviceId, "agent.seen", {
        agent: agent.key,
        ...(typeof expectedTurn === "number" ? { turn: expectedTurn } : {}),
      })
        .catch(() => {
          if (lastSeenMarkRef.current === mark) {
            lastSeenMarkRef.current = null;
          }
          if (didOptimisticFlip) {
            revertOptimisticAgentSeenInLiveStore(agent.deviceId, agent.key, expectedTurn);
          }
        })
        .finally(() => {
          if (inFlightSeenMarkRef.current === mark) {
            inFlightSeenMarkRef.current = null;
          }
        });
      // Synchronize sibling "done" instances in the same space so clicking one finished instance
      // doesn't leave sibling finished badges glowing until clicked one by one.
      acknowledgeAgentAndSpaceSiblings(agent, (devId, params) => rpcCall(devId, "agent.seen", params));
    }, AGENT_SEEN_ACK_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [agent.deviceId, agent.key, agent.status, agent.turn, agent.where, canMarkSeen]);

  useEffect(() => {
    const needsIncidentAck =
      Boolean(agent.errored) || hasPromptEvidence(agent);
    if (!canMarkSeen || !needsIncidentAck) return;
    const timer = window.setTimeout(() => {
      acknowledgeAgentAttention(agent.key, agent);
    }, AGENT_SEEN_ACK_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    agent.errored,
    agent.interaction?.kind,
    agent.interaction?.prompt,
    agent.key,
    agent.status,
    agent.statusKind,
    agent.statusNote,
    agent.statusSince,
    canMarkSeen,
  ]);

  useEffect(() => {
    if (!chatVisited || !visible || !agent.subagents) return;
    let alive = true;
    void rpcCall(agent.deviceId, "session.children", { agent: agent.key })
      .then((res) => {
        if (alive) setSubs(res.sessions);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.deviceId, agent.key, agent.subagents, agent.subagentsWorking, chatVisited, visible]);

  const activeSubKey = activeSub?.key;
  activeSubKeyRef.current = activeSubKey;
  useEffect(() => {
    eventsRetryGuardRef.current.invalidate();
    setRetryingEvents(false);
    if (!activeSubKey) {
      setSubEvents([]);
      setActiveChildSubs([]);
      setSubEventsError(null);
      setSubInitialLoading(false);
      return;
    }
    setSubEvents([]);
    setActiveChildSubs([]);
    setSubEventsError(null);
    setSubInitialLoading(true);
    const target = { agent: agent.key, sub: activeSubKey };
    const stream = startInlineSubagentStream({
      deviceId: agent.deviceId, agentKey: agent.key, subKey: activeSubKey,
      fetchEvents: limit => rpcCall(agent.deviceId, "session.events", { ...target, limit }),
      fetchChildren: () => rpcCall(agent.deviceId, "session.children", target),
      subscribe: (onEvent, onState) => subscribeStream(agent.deviceId, "session", target, onEvent, onState),
      onEventsChange: setSubEvents,
      onChildrenChange: setActiveChildSubs,
      onStatus: error => { setSubEventsError(error); setSubInitialLoading(false); },
      invalidateRetry: () => { eventsRetryGuardRef.current.invalidate(); setRetryingEvents(false); },
    });
    subStreamRef.current = stream;
    return () => {
      subStreamRef.current = null;
      stream.dispose();
    };
  }, [activeSubKey, agent.deviceId, agent.key]);

  useEffect(() => {
    if (!visible || !activeSubKey) return;
    let alive = true;
    let subPollTick = 0;
    const pollTimer = window.setInterval(() => {
      if (!alive || !visibleRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      subPollTick += 1;
      const stream = subStreamRef.current;
      if (!stream) return;
      const subLive = stream.isLive();
      if (!subLive) void stream.recover();
      if (subPollTick % (subLive ? 5 : 3) === 0) void stream.refreshChildren();
    }, 3_000);
    return () => {
      alive = false;
      window.clearInterval(pollTimer);
    };
  }, [activeSubKey, agent.deviceId, agent.key, visible]);

  const shellLiveRef = useRef(false);
  const shellCommitRef = useRef<(raw: string) => void>(() => {});
  useEffect(() => {
    if (!isPlainShellChat || activeMode !== "chat") return;
    let alive = true;
    shellLiveRef.current = false;
    let lines: string[] = [];

    const commit = (raw: string) => {
      if (!alive) return;
      lines = raw.split("\n");
      setShellRaw(raw);
    };
    shellCommitRef.current = commit;

    void rpcCall(agent.deviceId, "terminal.read", { agent: agent.key, lines: 220 })
      .then((res) => commit(res.text || res.ansi || ""))
      .catch(() => {});

    const unsubTerm = subscribeStream(
      agent.deviceId,
      "terminal",
      { agent: agent.key, lines: 220, rows: true },
      (ev) => {
        if (!alive || !ev) return;
        if (ev.kind === "terminal" && ev.screen) {
          commit(String(ev.screen.text || ev.screen.ansi || ""));
        } else if (ev.kind === "terminal_rows") {
          lines = applyRows(lines, ev);
          setShellRaw(lines.join("\n"));
        } else if (ev.kind === "portal_event") {
          ingestPortalStreamEvent(ev);
        }
      },
      (st) => {
        if (alive) shellLiveRef.current = st?.kind === "live";
      },
    );

    return () => {
      alive = false;
      shellLiveRef.current = false;
      unsubTerm();
    };
  }, [activeMode, agent.deviceId, agent.key, isPlainShellChat]);

  useEffect(() => {
    if (!visible || !isPlainShellChat || activeMode !== "chat") return;
    let alive = true;
    const pollTimer = window.setInterval(() => {
      if (!alive || shellLiveRef.current || !visibleRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void rpcCall(agent.deviceId, "terminal.read", { agent: agent.key, lines: 220 })
        .then((res) => {
          if (alive) shellCommitRef.current(res.text || res.ansi || "");
        })
        .catch(() => {});
    }, 2_000);
    return () => {
      alive = false;
      window.clearInterval(pollTimer);
    };
  }, [activeMode, agent.deviceId, agent.key, isPlainShellChat, visible]);

  const prevPollVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = prevPollVisibleRef.current;
    prevPollVisibleRef.current = visible;
    if (!visible || wasVisible || !chatVisited) return;
    let alive = true;
    if (!streamLiveRef.current && !streamHibernated && activeMode !== "chat" && agent.sessionKey) {
      const recoveryEpoch = sessionEpochRef.current;
      const recoveryDelta = extractSessionDeltaAnchor(eventsStateRef.current.events, eventsOwnerRef.current.sessionKey ?? agent.sessionKey, 80);
      void rpcCall(agent.deviceId, "session.events", { agent: agent.key, ...recoveryDelta, limit: 80 })
        .then((res) => { if (alive) applySessionEventsResponse("recovery", agent.key, agent.sessionKey, res, { reqEpoch: recoveryEpoch }); })
        .catch((err) => { if (alive) handleSessionEventsFailure(err, agent.key, agent.sessionKey, recoveryEpoch); });
    }
    if (hasSubsRef.current) {
      void rpcCall(agent.deviceId, "session.children", { agent: agent.key })
        .then((res) => {
          if (alive) setSubs(res.sessions);
        })
        .catch(() => {});
    }
    const stream = subStreamRef.current;
    if (activeSubKey && stream && !stream.isLive()) {
      void stream.recover();
      void stream.refreshChildren();
    }
    return () => {
      alive = false;
    };
  }, [activeMode, activeSubKey, agent.deviceId, agent.key, agent.sessionKey, applySessionEventsResponse, chatVisited, streamHibernated, visible]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Eagerly catch up ChatUI when switching term -> chat or returning to a visible chat tab within the 45s hibernation window.
  const catchupPrevRef = useRef<{
    agentKey: string;
    mode: "chat" | "term";
    visible: boolean;
    streamHibernated: boolean;
  }>({
    agentKey: agent.key,
    mode: activeMode,
    visible,
    streamHibernated,
  });
  const lastChatCatchupByAgentRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const prev = catchupPrevRef.current;
    const agentChanged = prev.agentKey !== agent.key;
    catchupPrevRef.current = {
      agentKey: agent.key,
      mode: activeMode,
      visible,
      streamHibernated,
    };
    const nowMs = Date.now();
    const lastCatchupAt = lastChatCatchupByAgentRef.current.get(agent.key) ?? 0;
    const shouldCatchup = shouldTriggerChatReturnCatchup({
      prevMode: prev.mode,
      nextMode: activeMode,
      prevVisible: prev.visible,
      nextVisible: visible,
      streamHibernated: streamHibernated || prev.streamHibernated,
      isShell: Boolean(agent.isShell),
      chatVisited: chatVisited || !agent.sessionKey,
      agentChanged,
      lastCatchupAt,
      nowMs,
      minIntervalMs: CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS,
    });
    if (!shouldCatchup) return;
    if (!agentChanged && prev.mode === "term" && activeMode === "chat") {
      modelMeta.refresh();
    }
    if (lastChatCatchupByAgentRef.current.size >= 64 && !lastChatCatchupByAgentRef.current.has(agent.key)) {
      const oldest = lastChatCatchupByAgentRef.current.keys().next().value;
      if (oldest !== undefined) lastChatCatchupByAgentRef.current.delete(oldest);
    }
    lastChatCatchupByAgentRef.current.set(agent.key, nowMs);
    const reqAgentKey = agent.key;
    const reqSessionKey = agent.sessionKey ?? eventsOwnerRef.current.sessionKey ?? null;
    const catchupEpoch = sessionEpochRef.current;
    const catchupDelta = extractSessionDeltaAnchor(eventsStateRef.current.events, reqSessionKey, 80);
    void rpcCall(agent.deviceId, "session.events", { agent: reqAgentKey, ...catchupDelta, limit: 80 })
      .then((res) => { if (!mountedRef.current || activeAgentKeyRef.current !== reqAgentKey) return; applySessionEventsResponse("reopened", reqAgentKey, reqSessionKey, res, { reqEpoch: catchupEpoch }); })
      .catch((err) => {
        if (lastChatCatchupByAgentRef.current.get(reqAgentKey) === nowMs) lastChatCatchupByAgentRef.current.delete(reqAgentKey);
        if (mountedRef.current) handleSessionEventsFailure(err, reqAgentKey, reqSessionKey, catchupEpoch);
      });
  }, [activeMode, agent.deviceId, agent.isShell, agent.key, agent.sessionKey, applySessionEventsResponse, chatVisited, handleSessionEventsFailure, streamHibernated, visible]);

  useEffect(() => {
    setAgyVersion(undefined);
    if (!chatVisited || agent.isShell) {
      setDiscoveredSlash([]);
      return;
    }
    let alive = true;
    void fetchAgentCommandsCached(agent.deviceId, agent.harness, agent.cwd, agent.key)
      .then((res) => {
        if (alive) {
          setAgyVersion(res.agyVersion);
          setDiscoveredSlash(res.commands);
        }
      })
      .catch(() => {
        if (alive) setDiscoveredSlash([]);
      });
    return () => {
      alive = false;
    };
  }, [agent.cwd, agent.deviceId, agent.harness, agent.isShell, agent.key, agent.programPid, agent.sessionKey, chatVisited]);

  const displayedEvents = activeSub ? subEvents : events;
  const promptState = useMemo(
    () => inspectAgentPrompt(agent, eventsState.events, eventsState.sessionKey),
    [agent, eventsState],
  );
  useLayoutEffect(() => {
    if (promptState.answered && eventsOwnerRef.current.agentKey === agent.key) settleAgentPrompt(agent);
  }, [agent, promptState.answered]);
  const prompt = !activeSub && hostOnline ? promptState.prompt : null;
  const openQuestionCall = prompt?.call;
  const promptEpoch = sessionEpochRef.current;
  const owner = prompt ? JSON.stringify([prompt.identity, promptEpoch]) : null;
  const actionOwner = openQuestionCall
    ? JSON.stringify([agent.key, agent.sessionKey, agent.programPid, promptEpoch, openQuestionCall.callId])
    : owner;
  const awaitingInput = Boolean(owner && submittedAskCallId !== actionOwner && dismissedAskCallId !== actionOwner);
  const shouldPollAskChoices = awaitingInput && (!openQuestionCall?.isAsync || !!prompt?.interaction?.choices?.length);
  const promptBusy = useRef(false);
  useLayoutEffect(() => {
    setDismissedAskCallId(null);
    setSeenLiveMenuCallId(null);
    setSubmittedAskCallId(null);
  }, [actionOwner]);
  useLayoutEffect(() => setChoiceScreen(null), [owner]);

  // Preserve the existing terminal prompt polling cadence while the menu is open.
  const CHOICE_POLL_MS = 900;
  const readMenu = useCallback(async () => {
    const res = await rpcCall(agent.deviceId, "terminal.read", { agent: agent.key, lines: CHOICE_SCREEN_LINES });
    return res.ansi || res.text || "";
  }, [agent.deviceId, agent.key]);
  useEffect(() => {
    if (!visible || activeMode !== "chat" || !shouldPollAskChoices || !owner) return;
    const reader = createChoiceReader(readMenu, lines => setChoiceScreen({ owner, lines }));
    const refresh = () => {
      if (document.visibilityState === "visible" && !promptBusy.current) void reader.refresh();
    };
    refresh();
    const timer = window.setInterval(refresh, CHOICE_POLL_MS);
    return () => {
      reader.close();
      window.clearInterval(timer);
    };
  }, [activeMode, owner, readMenu, choiceRefreshNonce, openQuestionCall?.callId, shouldPollAskChoices, visible]);

  const choiceLines = choiceScreen && choiceScreen.owner === owner ? choiceScreen.lines : undefined;
  const questionDeck = useMemo(() => {
    if (activeMode !== "chat" || !prompt || !awaitingInput) return null;
    const deck = currentPromptDeck(prompt, displayedEvents, choiceLines ?? [], agent.status);
    // An expanded menu that closed must not fall back to question one.
    if (deck?.asyncMessageReply && seenLiveMenuCallId && seenLiveMenuCallId === deck.callId) return null;
    return deck;
  }, [activeMode, agent.status, awaitingInput, choiceLines, displayedEvents, prompt, seenLiveMenuCallId]);
  useEffect(() => {
    if (questionDeck?.terminalMenuSynced && questionDeck.callId) setSeenLiveMenuCallId(questionDeck.callId);
  }, [questionDeck?.terminalMenuSynced, questionDeck?.callId]);
  const inputStatus = awaitingInput ? "blocked" : promptStatus(agent);
  const shellChat = useMemo(() => (isPlainShellChat ? parseTerminalChatTranscript(shellRaw) : null), [isPlainShellChat, shellRaw]);
  const foldedRows = useMemo(() => {
    if (isPlainShellChat) return [];
    if (activeMode !== "chat") return cachedFoldedRef.current;
    if (foldInputRef.current === displayedEvents && foldCacheRef.current?.mode === chatDisplayMode) return cachedFoldedRef.current;
    const res = foldConvEventsIncremental(foldCacheRef.current, displayedEvents, chatDisplayMode);
    foldInputRef.current = displayedEvents;
    foldCacheRef.current = res.cache;
    cachedFoldedRef.current = res.rows;
    return res.rows;
  }, [activeMode, chatDisplayMode, displayedEvents, isPlainShellChat]);
  const outgoingNowTick = outgoing.length > 0 ? nowTick : 0;
  const hasRecentOutgoing = useMemo(
    () => outgoing.length > 0 && outgoing.some((s) => s.state !== "failed" && outgoingNowTick - s.ts < 15_000),
    [outgoing, outgoingNowTick],
  );
  const isTurnBusy = useMemo(
    () =>
      isAgentTurnBusy(inputStatus, foldedRows, {
        errored: Boolean(agent.errored),
        statusSince: agent.statusSince,
        events: displayedEvents,
        now: nowTick,
        hasRecentOutgoing,
      }),
    [agent.errored, inputStatus, agent.statusSince, displayedEvents, foldedRows, hasRecentOutgoing, nowTick],
  );
  useEffect(() => {
    if (activeMode !== "chat" || !visible || agent.status !== "working" || outgoing.length > 0 || sending) return;
    let lastMeaningful: ConvEvent | undefined;
    for (let i = displayedEvents.length - 1; i >= 0; i -= 1) {
      const ev = displayedEvents[i];
      if (!ev || ev.kind === "usage") continue;
      lastMeaningful = ev;
      break;
    }
    if (!lastMeaningful || lastMeaningful.kind !== "turn_end" || !Number.isFinite(lastMeaningful.ts) || lastMeaningful.ts <= 0) {
      return;
    }
    const deadlineAt = lastMeaningful.ts + STALE_WORKING_RECHECK_DELAY_MS;
    const waitMs = deadlineAt - Date.now();
    if (waitMs <= 0) {
      setNowTick((prev) => (prev >= deadlineAt ? prev : Date.now()));
      return;
    }
    const timer = window.setTimeout(() => setNowTick(Date.now()), waitMs + 25);
    return () => window.clearTimeout(timer);
  }, [activeMode, agent.status, displayedEvents, outgoing.length, sending, visible]);
  const rewindTurns = useMemo(
    () => (activeSub || agent.isShell ? [] : extractRewindTurnsFromEvents(displayedEvents)),
    [activeSub, agent.isShell, displayedEvents],
  );
  const agentExitedToShell = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const fallbackTodoList = useMemo(
    () =>
      activeSub || agent.isShell || agentExitedToShell
        ? null
        : extractClientFallbackTodoList(displayedEvents, agent.harness, { preserveEmptyClear: true }),
    [activeSub, agent.harness, agent.isShell, agentExitedToShell, displayedEvents],
  );
  useEffect(() => {
    if (activeSub) return;
    if (agent.isShell || agentExitedToShell) {
      clearClientFallbackTodoList(agent.key);
      return;
    }
    syncClientFallbackTodoScope(agent.key, eventsState.sessionKey ?? agent.sessionKey);
    publishClientFallbackTodoList(agent.key, fallbackTodoList);
  }, [activeSub, agent.isShell, agent.key, agent.sessionKey, agentExitedToShell, eventsState.sessionKey, fallbackTodoList]);
  useEffect(() => {
    if (activeSub) return;
    publishAgentRecentEventsForProcessDetail(agent.key, displayedEvents, eventsState.sessionKey ?? agent.sessionKey);
  }, [activeSub, agent.key, agent.sessionKey, displayedEvents, eventsState.sessionKey]);
  const activeSubOptimistic = useMemo(
    () => (activeSub ? subOptimisticNotices.filter((n) => n.subKey === activeSub.key) : []),
    [activeSub, subOptimisticNotices],
  );
  useEffect(() => {
    if (!activeSub || subOptimisticNotices.length === 0) return;
    const latestTs = displayedEvents.reduce((max, ev) => (ev.ts > max ? ev.ts : max), 0);
    if (!latestTs) return;
    setSubOptimisticNotices((prev) =>
      prev.filter((n) => n.subKey !== activeSub.key || n.ts >= latestTs),
    );
  }, [activeSub, displayedEvents, subOptimisticNotices.length]);
  const rewindTurnsRef = useRef(rewindTurns);
  rewindTurnsRef.current = rewindTurns;
  const rewindIdentity = rewindOwner(agent);
  const handleRewindToMessage = useCallback(
    (eventId?: string, initialQuery = "") => {
      if (agent.isShell || activeSub) return;
      if (isTurnBusy) {
        toast("Agent 正在运行当前轮，请等待完成或先停止后再回退", true);
        return;
      }
      setRewindTarget(captureRewindTarget(rewindIdentity, rewindTurnsRef.current, eventId, initialQuery));
      setRewindInitialQuery(initialQuery);
      setRewindOpen(true);
    },
    [activeSub, agent.isShell, rewindIdentity, isTurnBusy, toast],
  );
  const isChatVisible = Boolean(visible && activeMode === "chat" && !chatDomHibernated);
  const liveArrivalScopeKey = `${agent.key}:${activeSub?.key ?? ""}:${eventsState.sessionKey ?? agent.sessionKey ?? ""}`;
  const liveArrivalTrackerRef = useRef(createLiveArrivalTracker(liveArrivalScopeKey));
  const freshLiveIds = useMemo(() => {
    const emptyReady = Boolean(hasRecentOutgoing || outgoing.length > 0 || sessionClearedNotice);
    const set = updateLiveArrivalTracker(liveArrivalTrackerRef.current, {
      scopeKey: liveArrivalScopeKey,
      items: collectDesktopLiveArrivalItems(foldedRows),
      isWorking: activeSub ? activeSub.status === "working" : isTurnBusy,
      emptyReady,
      isVisible: isChatVisible,
    });
    return set.size > 0 ? new Set(set) : EMPTY_FRESH_LIVE_IDS;
  }, [activeSub, foldedRows, hasRecentOutgoing, isChatVisible, isTurnBusy, liveArrivalScopeKey, outgoing.length, sessionClearedNotice]);
  useEffect(() => {
    if (hostOnline && (queued.length > 0 || Boolean(pendingSwitch)) && !isTurnBusy && agent.status === "working") {
      drainAgentQueueIfReady(agent);
    }
  }, [agent, hostOnline, isTurnBusy, pendingSwitch, queued.length]);
  const composerTelemetry = useMemo(
    () => computeTurnTelemetry(displayedEvents, usageReport, agent),
    [agent, displayedEvents, usageReport],
  );
  const effectiveModel = resolveEffectiveModelId({
    fetchedModel: modelMeta.currentModel,
    agentModel: agent.model,
    transcriptTurnModel: latestTranscriptModel,
  });
  const inlineQuota = useMemo(
    () =>
      agent.isShell
        ? null
        : pickInlineQuotaSummary(
            usageReport?.quotas,
            agent.harness,
            effectiveModel ?? usageReport?.model,
          ),
    [agent.harness, agent.isShell, effectiveModel, usageReport?.model, usageReport?.quotas],
  );
  const commitUsageReport = useCallback((targetKey: string, next: AgentUsageReport, isLite: boolean) => {
    const merged = isLite ? mergeLiteUsageReport(getAgentUsageSnapshot(targetKey), next) : next;
    setAgentUsageSnapshot(targetKey, merged);
  }, []);
  const usageRefreshMetaRef = useRef<{ key: string; at: number; prevStatus?: string }>({ key: agent.key, at: 0 });
  useEffect(() => {
    if (!visible && usageOpen) {
      setUsageOpen(false);
      setUsageAnchorEl(null);
      setUsageAnchorRect(null);
    }
  }, [usageOpen, visible]);
  useEffect(() => {
    setUsageOpen(false);
    setUsageAnchorEl(null);
    setUsageAnchorRect(null);
  }, [activeMode]);
  useEffect(() => {
    return () => {
      if (usageTimerRef.current) {
        window.clearTimeout(usageTimerRef.current.id);
        usageTimerRef.current = null;
      }
      if (usageWarmupTimerRef.current !== null) {
        window.clearTimeout(usageWarmupTimerRef.current);
        usageWarmupTimerRef.current = null;
      }
    };
  }, [agent.isShell, agent.key, visible]);
  useEffect(() => {
    const canFetch =
      visible &&
      !agent.isShell &&
      (Boolean(agent.sessionKey) || displayedEvents.length > 0 || agent.source === "hc" || agent.source === "herdr");
    if (!canFetch) return;
    const prev = usageRefreshMetaRef.current;
    const statusLeftWorking = prev.key === agent.key && prev.prevStatus === "working" && agent.status !== "working";
    usageRefreshMetaRef.current.prevStatus = agent.status;
    if (usageRequests.pending(agent.key) && !statusLeftWorking) return;
    const elapsed = Date.now() - (prev.key === agent.key ? prev.at : 0);
    const delay =
      statusLeftWorking || prev.key !== agent.key
        ? USAGE_POLL_SETTLE_DELAY_MS
        : elapsed >= USAGE_POLL_MIN_INTERVAL_MS
          ? USAGE_POLL_STEADY_DELAY_MS
          : USAGE_POLL_MIN_INTERVAL_MS - elapsed;
    const targetAt = Date.now() + delay;
    if (
      usageTimerRef.current &&
      usageTimerRef.current.key === agent.key &&
      usageTimerRef.current.targetAt <= targetAt + USAGE_POLL_COALESCE_WINDOW_MS
    ) {
      return;
    }
    if (usageTimerRef.current) {
      window.clearTimeout(usageTimerRef.current.id);
    }
    const reqKey = agent.key;
    const reqDevice = agent.deviceId;
    const reqStatus = agent.status;
    const id = window.setTimeout(() => {
      usageTimerRef.current = null;
      if (activeAgentKeyRef.current !== reqKey) return;
      usageRefreshMetaRef.current = { key: reqKey, at: Date.now(), prevStatus: reqStatus };
      const request = usageRequests.start(reqKey, true);
      if (!request) return;
      void rpcCall(reqDevice, "agent.usage", { agent: reqKey, lite: true })
        .then((res) => {
          if (!request.current()) return;
          commitUsageReport(reqKey, res, true);
          if (
            Array.isArray(res.quotas) &&
            res.quotas.length === 0 &&
            usageWarmupRetriedKeyRef.current !== reqKey &&
            activeAgentKeyRef.current === reqKey &&
            visibleRef.current &&
            (typeof document === "undefined" || !document.hidden)
          ) {
            usageWarmupRetriedKeyRef.current = reqKey;
            if (usageWarmupTimerRef.current !== null) {
              window.clearTimeout(usageWarmupTimerRef.current);
            }
            usageWarmupTimerRef.current = window.setTimeout(() => {
              usageWarmupTimerRef.current = null;
              if (activeAgentKeyRef.current !== reqKey || !visibleRef.current) return;
              if (typeof document !== "undefined" && document.hidden) return;
              if (usageRequests.pending(reqKey)) return;
              usageRefreshMetaRef.current = { key: reqKey, at: Date.now(), prevStatus: usageRefreshMetaRef.current.prevStatus };
              const request = usageRequests.start(reqKey, true);
              if (!request) return;
              void rpcCall(reqDevice, "agent.usage", { agent: reqKey, lite: true })
                .then((retryRes) => { if (request.current()) commitUsageReport(reqKey, retryRes, true); })
                .catch(() => {})
                .finally(request.finish);
            }, USAGE_QUOTA_WARMUP_RETRY_MS);
          }
        })
        .catch(() => {})
        .finally(request.finish);
    }, delay);
    usageTimerRef.current = { key: reqKey, id, targetAt };
  }, [agent.cacheHitPct, agent.contextTokens, agent.deviceId, agent.isShell, agent.key, agent.sessionKey, agent.source, agent.status, agent.updatedAt, usageRequests, commitUsageReport, displayedEvents.length, visible]);
  useEffect(() => {
    if (!visible || agent.isShell) return;
    const reqKey = agent.key;
    const reqDevice = agent.deviceId;
    const intervalId = window.setInterval(() => {
      if (activeAgentKeyRef.current !== reqKey || !visibleRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (usageRequests.pending(reqKey)) return;
      usageRefreshMetaRef.current = { key: reqKey, at: Date.now(), prevStatus: usageRefreshMetaRef.current.prevStatus };
      const request = usageRequests.start(reqKey, true);
      if (!request) return;
      void rpcCall(reqDevice, "agent.usage", { agent: reqKey, lite: true })
        .then((res) => { if (request.current()) commitUsageReport(reqKey, res, true); })
        .catch(() => {})
        .finally(request.finish);
    }, USAGE_QUOTA_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [agent.deviceId, agent.isShell, agent.key, usageRequests, commitUsageReport, visible]);
  const hostClockOffsetMs = hostClockOffsetMsRef.current;
  const convReconciled = useMemo(
    () => reconcileOutgoingGated(outgoing, foldedRows, agent.status, outgoingNowTick, isTurnBusy, hostClockOffsetMs),
    [agent.status, foldedRows, hostClockOffsetMs, isTurnBusy, outgoing, outgoingNowTick],
  );
  const reconciled = useMemo(() => {
    if (!isPlainShellChat || !shellChat) return convReconciled;
    const matchedIds: string[] = [];
    const expiredIds: string[] = [];
    const unmatched = outgoing.filter((item) => {
      if (item.state === "sending" || item.state === "failed") return true;
      const age = nowTick - item.ts;
      const matched = shellChat.turns.some((t) => shellTurnMatchesCommand(t, item.text));
      if (matched) {
        matchedIds.push(item.id);
        return false;
      }
      if (age > 4500) {
        expiredIds.push(item.id);
        return false;
      }
      return true;
    });
    return { unmatched, matchedIds, expiredIds, awaitingReply: false };
  }, [convReconciled, isPlainShellChat, nowTick, outgoing, shellChat]);

  const dedupedCaptured = useMemo(
    () => (!isPlainShellChat && !activeSub ? dedupeCapturedAgainstRows(captured, foldedRows) : []),
    [activeSub, captured, foldedRows, isPlainShellChat],
  );

  const threadScope = liveArrivalScopeKey + ":" + sessionEpochRef.current;
  const bubbleKeys = useMemo(() => advanceSendKeys(bubbleKeysRef.current, threadScope, foldedRows,
    isPlainShellChat || activeSub ? undefined : convReconciled.matchedRowIdx),
    [threadScope, foldedRows, isPlainShellChat, activeSub, convReconciled.matchedRowIdx]);
  useLayoutEffect(() => { bubbleKeysRef.current = bubbleKeys; }, [bubbleKeys]);
  const allSegments = useMemo(() => {
    if (isPlainShellChat) return [];
    if (activeMode !== "chat") return cachedSegmentsRef.current;
    return cachedSegmentsRef.current = segmentThread(foldedRows, reconciled, dedupedCaptured, hostClockOffsetMs, bubbleKeys);
  }, [activeMode, isPlainShellChat, dedupedCaptured, foldedRows, hostClockOffsetMs, reconciled, bubbleKeys]);
  const findOwner = useMemo(() => ({
    key: agent.key, deviceId: agent.deviceId,
    sessionKey: activeSubKey ?? agent.sessionKey ?? eventsState.sessionKey,
  }), [activeSubKey, agent.deviceId, agent.key, agent.sessionKey, eventsState.sessionKey]);
  const findScan = useMemo(() => createChatFindScan(displayedEvents, findQuery, findOpts), [displayedEvents, findOpts, findQuery]);
  const chatSearchResult = useMemo(() => {
    if (!findOpen || !findQuery.trim()) return null;
    if (!activeSubKey && agent.sessionKey && eventsState.sessionKey && eventsState.sessionKey !== agent.sessionKey) return null;
    return resolveChatFind(displayedEvents, findQuery, findOpts, findTarget, findOwner, findScan);
  }, [activeSubKey, agent.sessionKey, eventsState.sessionKey, displayedEvents, findOpen, findOpts, findQuery, findTarget, findOwner, findScan]);
  const chatSearchMatches = chatSearchResult?.matches ?? [];
  const findIdx = chatSearchResult?.index ?? -1;
  const activeChatMatch = chatSearchMatches[findIdx];

  const readingServer = settingsStore.use(s => s.server);
  const readingViewer = settingsStore.use(s => s.deviceId);
  const readingOwner = chatReadingOwner(readingServer, readingViewer, agent, eventsState.sessionKey, activeSubKey);
  const reader = useMemo(() => new ChatReadingSession(readingOwner), [readingOwner, rewindIdentity, activeSubKey]);
  const enteringReading = readingSessionRef.current !== reader || !initialPositionedRef.current || readingModeRef.current !== chatDisplayMode;
  const readingPlan = isChatVisible && !activeChatMatch ? reader.plan(foldedRows, enteringReading) : undefined;
  const readingTarget = readingPlan?.target;
  const { page, before, after, reveal, shift } = useChatWindow(
    allSegments, threadScope, atBottom && !readingTarget, activeChatMatch?.eventId ?? readingTarget, isChatVisible, chatScrollRef,
  );
  const timelineSegments = page.segments;
  const hasPeerTurnRow = useMemo(() => foldedRows.some((r) => r.kind === "peer"), [foldedRows]);
  const turnRailAgents = liveStore.use((s) => (turnRailEnabled && hasPeerTurnRow ? s.agents : undefined));
  const turnRailSplitRoot = shellStore.use((s) => { const t = turnRailEnabled && hasPeerTurnRow && !mobile ? s.tabs.find((x) => x.id === s.active) : undefined; return t?.split && !t.split.zoomedPaneId ? t.split.root : undefined; });
  const showRail = useMemo(() => turnRailEnabled && !activeSub && !isPlainShellChat && hasMultipleTurns(foldedRows),
    [activeSub, foldedRows, isPlainShellChat, turnRailEnabled]);
  const beforeJump = useCallback(() => {
    readingSessionRef.current?.moved();
    stickRef.current = false;
    readingAnchorRef.current = null;
    peerExpandAnchorRef.current = null;
    setAtBottom(false);
  }, []);
  const lastRowsSegIdx = useMemo(() => {
    for (let i = timelineSegments.length - 1; i >= 0; i -= 1) {
      if (timelineSegments[i]?.kind === "rows") return i;
    }
    return -1;
  }, [timelineSegments]);

  const installedPlugins = pluginStore.use((s) => s);
  const allSlashCommands = useMemo(() => {
    const extCmds: SlashCommandItem[] = getInstalledPluginCommands(installedPlugins).map((c) => ({
      name: c.name,
      description: `${c.description}（扩展：${c.pluginNameZh}）`,
      category: "custom",
      source: "user",
    }));
    return mergeSlashCommands(builtinSlashCommands(agent.harness, agent.isShell), [...discoveredSlash, ...extCmds]);
  }, [agent.harness, agent.isShell, discoveredSlash, installedPlugins]);
  const parsedLeadingSlash = !agent.isShell && !activeSub ? parseLeadingSlashToken(text, allSlashCommands) : null;
  const rawLeadingSlash =
    composerComposing && compHadChipRef.current === false ? null : parsedLeadingSlash;
  const leadingSlash =
    rawLeadingSlash && chipDismissedPrefix?.toLowerCase() !== rawLeadingSlash.rawToken.toLowerCase()
      ? rawLeadingSlash
      : null;
  const composerInputValue = leadingSlash ? leadingSlash.rest : text;
  const isBtwDraft = !agent.isShell && !activeSub && attachments.length === 0 && /^\/btw(?:\s|$)/i.test(text.trim());

  useEffect(() => {
    if (chipDismissedPrefix && (!rawLeadingSlash || !text.trim())) {
      setChipDismissedPrefix(null);
    }
  }, [chipDismissedPrefix, rawLeadingSlash, text]);

  const slashQuery = !agent.isShell && !activeSub ? extractSlashQuery(text) : null;
  const matchedSlash = useMemo(
    () => (slashQuery === null ? [] : matchSlashCommands(allSlashCommands, slashQuery, slashCategory)),
    [allSlashCommands, slashCategory, slashQuery],
  );
  const slashOpen =
    slashQuery !== null &&
    slashDismissedFor !== text &&
    (matchedSlash.length > 0 || slashCategory !== "all" || Boolean(slashQuery));

  useEffect(() => {
    setSlashIdx(0);
  }, [slashQuery, slashCategory]);

  useEffect(() => {
    const toDrop = [...reconciled.matchedIds, ...reconciled.expiredIds];
    if (toDrop.length > 0) pruneOutgoingSends(agent.key, toDrop, reconciled.claimedRowIds);
  }, [agent.key, reconciled.claimedRowIds, reconciled.expiredIds, reconciled.matchedIds]);

  const refreshRootSubs = useCallback(() => {
    void rpcCall(agent.deviceId, "session.children", { agent: agent.key })
      .then((res) => setSubs(res.sessions))
      .catch(() => {});
  }, [agent.deviceId, agent.key]);

  const selectSubInPlace = useCallback((s: SubSession, ancestors: SubSession[]) => {
    setSubTrail([...ancestors, s]);
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  const openSubAsideView = useCallback(
    (s: SubSession, ancestors: SubSession[]) => {
      openSubagentAside(agent.key, s, [...ancestors, s]);
    },
    [agent.key],
  );

  const selectCrumbIndex = useCallback((idx: number) => {
    setSubTrail((prev) => prev.slice(0, idx + 1));
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  const goRootSub = useCallback(() => {
    setSubTrail([]);
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  const knownSubCount = Math.max(agent.subagents ?? 0, subs.length);
  useEffect(() => {
    if (subs.length > 0) setSwarmSubsSnapshot(agent.key, subs);
  }, [agent.key, subs]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSelectFromSidebar = (ev: Event) => {
      const detail = (ev as CustomEvent<PocketSelectSubagentDetail>).detail;
      if (!detail || detail.agentKey !== agent.key || !detail.sub) return;
      if (detail.aside) {
        openSubAsideView(detail.sub, []);
      } else {
        selectSubInPlace(detail.sub, []);
      }
    };
    window.addEventListener(POCKET_SELECT_SUBAGENT_EVENT, onSelectFromSidebar);
    return () => window.removeEventListener(POCKET_SELECT_SUBAGENT_EVENT, onSelectFromSidebar);
  }, [agent.key, openSubAsideView, selectSubInPlace]);
  useEffect(() => {
    if (!embedded || !onSubHeadChange) return;
    if (knownSubCount === 0 && subTrail.length === 0) {
      onSubHeadChange(null);
      return;
    }
    onSubHeadChange({
      trail: subTrail,
      rootSubs: subs,
      activeSubs: activeChildSubs,
      knownCount: knownSubCount,
      onGoRoot: goRootSub,
      onSelectCrumbIndex: selectCrumbIndex,
      onSelectSub: selectSubInPlace,
      onOpenAside: openSubAsideView,
      onRefresh: refreshRootSubs,
    });
  }, [
    activeChildSubs,
    embedded,
    goRootSub,
    knownSubCount,
    onSubHeadChange,
    openSubAsideView,
    refreshRootSubs,
    selectCrumbIndex,
    selectSubInPlace,
    subTrail,
    subs,
  ]);

  useEffect(() => {
    return () => {
      onSubHeadChange?.(null);
    };
  }, [onSubHeadChange]);

  const busyHere = activeSub ? activeSub.status === "working" : isTurnBusy;
  const turn = useMemo(() => {
    if (!busyHere) return null;
    const pendingPrompt = activeSub ? undefined : reconciled.unmatched
      .filter((s) => (s.state === "sent" || s.state === "sending") && s.delivery !== "steer").at(-1);
    return resolveTimelineTurn(foldedRows, {
      events: displayedEvents, hostClockOffsetMs, outgoing: pendingPrompt,
      statusSince: activeSub ? activeSub.statusSince : agent.status === "working" ? agent.statusSince : undefined,
    });
  }, [activeSub, agent.status, agent.statusSince, busyHere, displayedEvents, foldedRows, hostClockOffsetMs, reconciled.unmatched]);

  const rawTerminalQueued = useMemo(
    () =>
      activeSub
        ? []
        : agent.queuedItems?.length
          ? agent.queuedItems
          : agent.queued && agent.queuedText
            ? [agent.queuedText]
            : [],
    [activeSub, agent.queued, agent.queuedItems, agent.queuedText],
  );
  const terminalQueuedItems = useMemo(
    () =>
      filterTerminalQueuedItems(
        rawTerminalQueued,
        reconciled.unmatched,
        queued.map((q) => q.text),
        injectedTerminalTexts,
        foldedRows,
      ),
    [foldedRows, injectedTerminalTexts, queued, rawTerminalQueued, reconciled.unmatched],
  );

  const hasAnyRenderedRows =
    foldedRows.length > 0 ||
    reconciled.unmatched.length > 0 ||
    captured.length > 0 ||
    terminalQueuedItems.length > 0 ||
    Boolean(shellChat && (shellChat.turns.length > 0 || shellChat.preambleLines.length > 0));
  const hasAnyRenderedRowsRef = useRef(hasAnyRenderedRows);
  hasAnyRenderedRowsRef.current = hasAnyRenderedRows;
  const foldedRowsLenRef = useRef(foldedRows.length);
  foldedRowsLenRef.current = foldedRows.length;
  const activeSubRef = useRef(Boolean(activeSub));
  activeSubRef.current = Boolean(activeSub);
  const isPlainShellChatRef = useRef(isPlainShellChat);
  isPlainShellChatRef.current = isPlainShellChat;

  const hiddenSinceRef = useRef<number | null>(visible ? null : Date.now());
  useEffect(() => {
    if (visible) {
      hiddenSinceRef.current = null;
    } else if (hiddenSinceRef.current === null) {
      hiddenSinceRef.current = Date.now();
    }
  }, [visible]);

  const trimTailWindowNow = useCallback((maxEvents: number, keepEvents: number, bufferedPos?: string): boolean => {
    if (findOpenRef.current || loadingOlderRef.current || activeSubRef.current) return false;
    const cur = eventsStateRef.current;
    const sid = cur.sessionKey;
    if (!sid || eventsOwnerRef.current.sessionKey !== sid) return false;
    if (cur.events.length <= maxEvents) return false;
    const keep = foregroundTailKeep(cur.events, keepEvents, bufferedPos);
    if (cur.events.length <= keep) return false;
    const bounded = computeBoundedChatTailWindow(
      cur.events,
      Math.max(maxEvents, keep),
      keep,
      olderCursorRef.current ?? undefined,
    );
    if (!bounded.trimmed || !bounded.olderCursor) return false;
    const targetCursor = bounded.olderCursor;
    setEventsState((prev) => {
      if (prev.sessionKey !== sid || prev.events.length <= maxEvents) return prev;
      if (prev.events === cur.events) {
        return { ...prev, events: bounded.events };
      }
      const idx = prev.events.findIndex(
        (ev) => typeof ev.pos === "string" && ev.pos.trim() === targetCursor,
      );
      if (idx <= 0) return prev;
      return { ...prev, events: prev.events.slice(idx) };
    });
    setOlderCursor((prev) => (eventsOwnerRef.current.sessionKey === sid ? targetCursor : prev));
    return true;
  }, []);

  // Foreground bounded DOM window: while pinned to bottom with no find/older-load active,
  // trim excess head events at a clean `pos` boundary so WebKit RenderObject memory stays bounded.
  useLayoutEffect(() => {
    if (!visible || activeMode !== "chat" || activeSub) return;
    if (!atBottom || !stickRef.current || findOpen || loadingOlder) return;
    if (eventsState.events.length <= CHAT_FOREGROUND_MAX_EVENTS) return;
    const scrollEl = chatScrollRef.current;
    const column = chatColumnRef.current;
    if (!scrollEl || !column || scrollEl.clientHeight <= 0) return;
    if (scrollEl.scrollHeight <= scrollEl.clientHeight + CHAT_AUTO_FILL_BUFFER_PX) return;
    trimTailWindowNow(CHAT_FOREGROUND_MAX_EVENTS, CHAT_FOREGROUND_KEEP_EVENTS, bufferedChatPosition(scrollEl, column));
  }, [activeMode, activeSub, atBottom, eventsState.events.length, findOpen, loadingOlder, trimTailWindowNow, visible]);

  // Hidden-tab tail trim (applies to ALL hidden tabs including actively `working` agents):
  // keeps the DOM warmly mounted (zero flash on return) while capping offscreen DOM node count.
  useEffect(() => {
    if (visible || findOpen || activeSub) return;
    if (eventsState.events.length <= CHAT_HIDDEN_TRIM_MAX_EVENTS) return;
    const hiddenSince = hiddenSinceRef.current ?? Date.now();
    hiddenSinceRef.current = hiddenSince;
    const remaining = CHAT_HIDDEN_TRIM_DELAY_MS - (Date.now() - hiddenSince);
    if (remaining <= 0) {
      trimTailWindowNow(CHAT_HIDDEN_TRIM_MAX_EVENTS, CHAT_HIDDEN_TRIM_KEEP_EVENTS);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!visibleRef.current) {
        trimTailWindowNow(CHAT_HIDDEN_TRIM_MAX_EVENTS, CHAT_HIDDEN_TRIM_KEEP_EVENTS);
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [activeSub, eventsState.events.length, findOpen, trimTailWindowNow, visible]);

  const smoothScrollUntilRef = useRef(0);
  const userWheelUpUntilRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const releasePointer = () => {
      chatPointerDownRef.current = false;
    };
    window.addEventListener("pointerup", releasePointer, true);
    window.addEventListener("pointercancel", releasePointer, true);
    window.addEventListener("blur", releasePointer);
    return () => {
      window.removeEventListener("pointerup", releasePointer, true);
      window.removeEventListener("pointercancel", releasePointer, true);
      window.removeEventListener("blur", releasePointer);
    };
  }, []);

  const hasChatSelectionInside = useCallback((el: HTMLElement): boolean => {
    if (chatPointerDownRef.current) return true;
    if (typeof window === "undefined") return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    return el.contains(sel.anchorNode) || el.contains(sel.focusNode);
  }, []);

  // Soft pressure only trims background tabs. At hard pressure a split view
  // can be the only tab left. Reuse the warm window in pinned panes, preserving
  // the visible rows, the refill buffer and a lossless shared-pos cursor.
  useEffect(() => {
    const onMemoryPressure = (event: Event) => {
      if (!visibleRef.current) {
        trimTailWindowNow(CHAT_HIDDEN_TRIM_MAX_EVENTS, CHAT_HIDDEN_TRIM_KEEP_EVENTS);
        return;
      }
      if ((event as CustomEvent).detail?.level !== "hard" || !stickRef.current || !atBottom || !isChatVisible) return;
      const { events } = eventsStateRef.current;
      if (events.length <= CHAT_HIDDEN_TRIM_MAX_EVENTS || findOpenRef.current || loadingOlderRef.current || activeSubRef.current) return;
      const el = chatScrollRef.current;
      const column = chatColumnRef.current;
      if (!el || !column || hasChatSelectionInside(el)) return;
      const pos = pressureTailPosition(el, column, events);
      if (pos) trimTailWindowNow(CHAT_HIDDEN_TRIM_MAX_EVENTS, CHAT_HIDDEN_TRIM_KEEP_EVENTS, pos);
    };
    window.addEventListener("pocket:memory-pressure", onMemoryPressure);
    return () => window.removeEventListener("pocket:memory-pressure", onMemoryPressure);
  }, [atBottom, hasChatSelectionInside, isChatVisible, trimTailWindowNow]);

  const firstChatRow = foldedRows[0]?.id;
  useLayoutEffect(() => {
    if (!atBottom && isChatVisible && chatColumnRef.current && !chatColumnRef.current.dataset.chatWindowed) rememberChatTailSizes(chatColumnRef.current);
  }, [atBottom, firstChatRow, isChatVisible, liveArrivalScopeKey]);

  const programmaticScrollUntilRef = useRef<number>(0);
  const programmaticScrollCountRef = useRef<number>(0);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollCountRef.current += 1;
    programmaticScrollUntilRef.current = Date.now() + 80;
  }, []);

  // React commits, image decode and content-visibility remeasurement can all move a row.
  // Correct only displacement above the reader; keep unprocessed wheel movement intact.
  const syncReadingPosition = useCallback((el: HTMLElement, refresh = false) => {
    const column = chatColumnRef.current;
    if (!column || stickRef.current) {
      readingAnchorRef.current = null;
      return;
    }
    const anchor = readingAnchorRef.current;
    const previousTop = el.scrollTop;
    const replacement = anchor && !column.contains(anchor.row) && !refresh && !reader.awaitingOlder
      ? reader.restore(el, column, anchor) : null;
    const restored = replacement ? el.scrollTop - previousTop : restoreReadingAnchor(el, column, anchor);
    if (restored !== 0) {
      markProgrammaticScroll();
      programmaticScrollTopRef.current = el.scrollTop;
    }
    prevScrollTopRef.current += restored;
    if (refresh || !anchor || !column.contains(anchor.row)) {
      readingAnchorRef.current = replacement ?? reader.capture(el, column, anchor);
    }
  }, [markProgrammaticScroll, reader]);

  const clampAndPinBottom = useCallback((el: HTMLDivElement, allowNonZero = true) => {
    readingAnchorRef.current = null;
    const target = allowNonZero ? computeClampedBottomScrollTop(el.scrollHeight, el.clientHeight) : 0;
    markProgrammaticScroll();
    el.scrollTop = target;
    programmaticScrollTopRef.current = el.scrollTop;
    prevScrollTopRef.current = el.scrollTop;
  }, [markProgrammaticScroll]);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const onPeerCardToggle = (ev: Event) => {
      const detail = (ev as CustomEvent<PocketPeerCardToggleDetail>).detail;
      // Release stick-to-bottom SYNCHRONOUSLY before DOM expansion/collapse so ResizeObserver,
      // useLayoutEffect, and pinned_bottom_drift never yank focus away from the HRP card.
      stickRef.current = false;
      historyInputRef.current = true;
      smoothScrollUntilRef.current = 0;
      setAtBottom(false);
      if (detail?.expanding) {
        peerExpandAnchorRef.current = { rowId: detail.rowId ?? "", locked: true };
      } else {
        peerExpandAnchorRef.current = null;
      }
    };
    el.addEventListener(POCKET_PEER_CARD_TOGGLE_EVENT, onPeerCardToggle);
    return () => el.removeEventListener(POCKET_PEER_CARD_TOGGLE_EVENT, onPeerCardToggle);
  }, [activeMode, chatVisited, visible]);

  const scrollToBottom = useCallback((smooth = false) => {
    readingSessionRef.current?.forget();
    peerExpandAnchorRef.current = null;
    stickRef.current = true;
    readingAnchorRef.current = null;
    historyInputRef.current = false;
    userWheelUpUntilRef.current = 0;
    setAtBottom(true);
    setUnreadCount(0);
    const el = chatScrollRef.current;
    if (!el) return;
    if (smooth && !after.current) {
      smoothScrollUntilRef.current = Date.now() + CHAT_SMOOTH_SCROLL_SETTLE_MS;
      el.scrollTo({ top: computeClampedBottomScrollTop(el.scrollHeight, el.clientHeight), behavior: "smooth" });
    } else {
      smoothScrollUntilRef.current = 0;
      clampAndPinBottom(el, hasAnyRenderedRowsRef.current);
    }
  }, [after, clampAndPinBottom]);

  // Only callbacks from the current page may start a read. An auto-fill burst
  // owns all its intermediate cursors, including after a partial paint.
  const loadOlderEvents = useCallback(async (opts?: { autoFill?: boolean }) => {
    const startCursor = olderCursorRef.current ?? olderCursor;
    if (!startCursor || inFlightCursorRef.current !== null) return;
    inFlightCursorRef.current = startCursor;
    loadingOlderRef.current = true;
    const isAutoFill = Boolean(opts?.autoFill);
    if (isAutoFill) autoFillCountRef.current += 1;
    // A later return-to-bottom must win over a slow page response.
    if (!isAutoFill) {
      historyInputRef.current = false; stickRef.current = false; setAtBottom(false);
      if (chatScrollRef.current) syncReadingPosition(chatScrollRef.current, true);
    }
    const reqEpoch = sessionEpochRef.current, reqAgentKey = agent.key;
    const reqSessionKey = eventsOwnerRef.current.sessionKey ?? sessionTrackRef.current.sessionKey ?? agent.sessionKey ?? null;
    setLoadingOlder(true); setLoadOlderError(false);
    let accumulated: ConvEvent[] = [];
    try {
      const pageLimit = isAutoFill ? 300 : 200;
      const maxBurstPages = isAutoFill ? CHAT_AUTO_FILL_BURST_PAGES : 1;
      const maxEmptyPages = 4;
      const maxEvents = typeof MAX_PAGINATED_EVENTS === "number" ? MAX_PAGINATED_EVENTS : 20_000;
      const checkCap = (thread: ChatThread, pageEvents: ConvEvent[], nextCur: string | null) =>
        thread.events.length >= maxEvents &&
        (Boolean(nextCur) || (pageEvents.length > 0 && !thread.events.some((e) => e.id === pageEvents[0]!.id)));
      let curCursor: string | null = startCursor;
      let latestOwner = eventsOwnerRef.current;
      let runningThread: ChatThread | null = typeof eventsStateRef !== "undefined" ? eventsStateRef.current : null;
      let loadedPages = 0;
      let emptyPages = 0;

      while (curCursor && loadedPages < maxBurstPages && emptyPages < maxEmptyPages) {
        const reqCursor: string = curCursor;
        const fetched = typeof fetchOlderHistoryPageWithRetry === "function"
          ? await fetchOlderHistoryPageWithRetry({
              isAutoFill,
              isStale: () => reqEpoch !== sessionEpochRef.current,
              fetchPage: (limit) => rpcCall(agent.deviceId, "session.events", { agent: agent.key, before: reqCursor, limit }),
            })
          : { stale: false as const, result: await rpcCall(agent.deviceId, "session.events", { agent: agent.key, before: reqCursor, limit: pageLimit }) };
        if (fetched.stale || reqEpoch !== sessionEpochRef.current) return;
        const res = fetched.result;
        const verdict = reconcileSessionEventsBatch({
          kind: "older", prevEvents: [], owner: latestOwner, track: sessionTrackRef.current,
          requestAgentKey: reqAgentKey, requestSessionKey: reqSessionKey,
          responseSessionKey: res.sessionKey, responseEvents: res.events,
          more: res.more, nextBefore: res.nextBefore, beforeCursor: curCursor,
        });
        if (verdict.action === "discard") return;
        latestOwner = verdict.nextOwner;
        curCursor = verdict.olderCursor === reqCursor && res.events.length === 0 ? null : (verdict.olderCursor ?? null);
        eventsOwnerRef.current = latestOwner;
        let clippedByCap = false;
        if (res.events.length > 0) {
          accumulated = accumulated.length
            ? mergeConvEvents(accumulated, res.events, { maxEvents: Math.max(4000, accumulated.length + res.events.length) })
            : res.events;
          // Flush each page incrementally so autoFill fills the viewport immediately.
          const pageEvents = res.events, committedSessionKey = latestOwner.sessionKey;
          if (runningThread) {
            runningThread = advanceChatThread(runningThread, committedSessionKey, pageEvents, "older");
            if (checkCap(runningThread, pageEvents, curCursor)) clippedByCap = true;
          }
          setEventsState((prev) => {
            const next = advanceChatThread(prev, committedSessionKey, pageEvents, "older");
            if (checkCap(next, pageEvents, curCursor)) clippedByCap = true;
            return next;
          });
          loadedPages += 1;
          emptyPages = 0;
        } else {
          emptyPages += 1;
        }
        if (clippedByCap) {
          curCursor = null;
          setHasLoadedOlder(false);
          olderCursorRef.current = null;
          setOlderCursor(null);
          break;
        }
        if (res.events.length > 0 || !curCursor) setHasLoadedOlder(true);
        olderCursorRef.current = curCursor; setOlderCursor(curCursor);
        if (res.events.length === 0) {
          if (!curCursor) break;
          continue;
        }
        const scrollEl = chatScrollRef.current;
        const viewportFilled = Boolean(scrollEl && scrollEl.clientHeight > 0 && scrollEl.scrollHeight > scrollEl.clientHeight + CHAT_AUTO_FILL_BUFFER_PX);
        if (!shouldContinueAutoFillBurst({ isAutoFill, nextCursor: curCursor, prevCursor: reqCursor, loadedPages, maxBurstPages, accumulatedFoldedRows: foldConvEvents(accumulated, chatDisplayMode).length, totalEventCount: runningThread?.events.length ?? accumulated.length, viewportFilled })) break;
      }
    } catch (e) {
      if (isAutoFill && accumulated.length > 0) return;
      if (reqEpoch === sessionEpochRef.current && sessionTrackRef.current.agentKey === reqAgentKey && (reqSessionKey === null || sessionTrackRef.current.sessionKey === reqSessionKey)) {
        if (typeof isSessionEventsGoneError === "function" && isSessionEventsGoneError(e) && reqSessionKey && typeof goneSessionRef !== "undefined" && typeof invalidateCachedSession === "function") { goneSessionRef.current = `${reqAgentKey}\0${reqSessionKey}`; invalidateCachedSession(reqAgentKey, reqSessionKey); }
        setLoadOlderError(true); toast((e as Error).message, true);
      }
    } finally {
      if (reqEpoch === sessionEpochRef.current && inFlightCursorRef.current === startCursor) {
        inFlightCursorRef.current = null; loadingOlderRef.current = false; setLoadingOlder(false);
      }
    }
  }, [agent.deviceId, agent.key, agent.sessionKey, chatDisplayMode, olderCursor, syncReadingPosition, toast]);
  const loadOlderEventsRef = useRef(loadOlderEvents);
  loadOlderEventsRef.current = loadOlderEvents;

  const measureAndReportChatLayoutGap = useCallback(() => {
    if (!visibleRef.current || activeMode !== "chat" || !initialPositionedRef.current) return;
    if (activeSubRef.current || isPlainShellChatRef.current) return;
    const scrollEl = chatScrollRef.current;
    const colEl = chatColumnRef.current;
    if (!scrollEl || !colEl || scrollEl.clientHeight <= 0) return;
    const selectionActive = hasChatSelectionInside(scrollEl);
    const smoothActive = Date.now() < smoothScrollUntilRef.current;
    const effectiveStick = stickRef.current && !selectionActive && !smoothActive;
    const scrollRect = scrollEl.getBoundingClientRect();
    const colRect = colEl.getBoundingClientRect();
    const gap = chatGapReporterRef.current?.report(
      { agentKey: activeAgentKeyRef.current, sessionKey: eventsOwnerRef.current.sessionKey ?? null },
      {
        clientHeight: scrollEl.clientHeight,
        scrollHeight: scrollEl.scrollHeight,
        scrollTop: scrollEl.scrollTop,
        viewportBottom: scrollRect.bottom,
        contentBottom: colRect.bottom,
        hasMore: Boolean(olderCursorRef.current),
        loadingOlder: loadingOlderRef.current,
        stickToBottom: effectiveStick,
        rowCount: foldedRowsLenRef.current,
        eventCount: eventsLenRef.current,
      },
    );
    const actualOverscrollPx = computeOverscrollPastBottomPx(
      scrollEl.scrollTop,
      scrollEl.scrollHeight,
      scrollEl.clientHeight,
    );
    if (gap?.anomaly === "underfilled_with_more" && shouldAutoFillOlderHistory({ visible: visibleRef.current, activeMode, hasActiveSub: activeSubRef.current, isPlainShellChat: isPlainShellChatRef.current, initialPositioned: initialPositionedRef.current, olderCursor: olderCursorRef.current, loadingOlder: loadingOlderRef.current, inFlight: inFlightCursorRef.current !== null, loadOlderError: loadOlderErrorRef.current, clientHeight: scrollEl.clientHeight, scrollHeight: scrollEl.scrollHeight, autoFillCount: autoFillCountRef.current, loadedEventCount: eventsLenRef.current, visibleRowCount: foldedRowsLenRef.current })) {
      void loadOlderEventsRef.current({ autoFill: true });
    } else if (gap?.anomaly === "pinned_bottom_drift" && effectiveStick) {
      clampAndPinBottom(scrollEl, true);
    } else if (gap?.anomaly === "overscroll_bottom_void") {
      if (effectiveStick) {
        clampAndPinBottom(scrollEl, true);
      } else if (actualOverscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX) {
        // Clamp genuine elastic overscroll past maxScrollTop without yanking an unstuck reader back to bottom.
        markProgrammaticScroll();
        scrollEl.scrollTop = computeClampedBottomScrollTop(scrollEl.scrollHeight, scrollEl.clientHeight);
        prevScrollTopRef.current = scrollEl.scrollTop;
      }
    }
  }, [activeMode, clampAndPinBottom, hasChatSelectionInside, markProgrammaticScroll]);
  const measureAndReportChatLayoutGapRef = useRef(measureAndReportChatLayoutGap);
  measureAndReportChatLayoutGapRef.current = measureAndReportChatLayoutGap;

  useEffect(() => {
    if (!initialPositionedRef.current || readingSessionRef.current !== reader) return;
    const eventId = displayedEvents[displayedEvents.length - 1]?.id;
    const capturedId = captured[captured.length - 1]?.id;
    if (eventId || capturedId) {
      const next = reader.observeTail(JSON.stringify([eventId, capturedId]), stickRef.current && atBottom);
      if (next !== unreadCount) setUnreadCount(next);
    }
  }, [atBottom, captured, displayedEvents, reader, unreadCount]);

  useLayoutEffect(() => {
    const justEnteredChat = prevModeRef.current !== "chat" && activeMode === "chat";
    const justBecameVisible = !prevVisibleRef.current && visible;
    prevModeRef.current = activeMode;
    prevVisibleRef.current = visible;
    if (readingSessionRef.current !== reader) {
      readingSessionRef.current = reader;
      initialPositionedRef.current = false;
      readingAnchorRef.current = null;
      stickRef.current = true;
      prevScrollTopRef.current = 0;
      programmaticScrollTopRef.current = null;
      setUnreadCount(reader.unreadCount);
      setAtBottom(!reader.windowTarget);
    }
    if (!visible || activeMode !== "chat") {
      readingModeRef.current = null;
      return;
    }
    const el = chatScrollRef.current;
    if (!el || el.clientHeight <= 0) return;
    lastObservedClientHeightRef.current = el.clientHeight;
    const hasAnyRows = hasAnyRenderedRows;
    const column = chatColumnRef.current;
    if (activeChatMatch) reader.moved(); // Search owns the viewport until the user leaves it.
    readingModeRef.current = chatDisplayMode;
    if (readingPlan && column && hasAnyRows) {
      const restored = readingPlan.missing ? null : reader.restore(el, column);
      if (!restored) {
        // The SWR tail can be shorter than the old viewport. Start at available history, never
        // consume the badge or fetch pages speculatively. A manual older page can still recover it.
        reader.defer(readingPlan.head);
        el.scrollTop = 0;
      }
      readingAnchorRef.current = restored ?? reader.capture(el, column);
      markProgrammaticScroll();
      programmaticScrollTopRef.current = prevScrollTopRef.current = el.scrollTop;
      initialPositionedRef.current = true;
      stickRef.current = false;
      setAtBottom(false);
      setUnreadCount(reader.unreadCount);
    } else if ((justEnteredChat || justBecameVisible) && initialPositionedRef.current && !stickRef.current) {
      const maxTop = computeClampedBottomScrollTop(el.scrollHeight, el.clientHeight);
      markProgrammaticScroll();
      el.scrollTop = Math.min(maxTop, prevScrollTopRef.current);
      programmaticScrollTopRef.current = el.scrollTop;
      prevScrollTopRef.current = el.scrollTop;
      syncReadingPosition(el, true);
    } else if (!initialPositionedRef.current && hasAnyRows) {
      clampAndPinBottom(el, true);
      initialPositionedRef.current = true;
      stickRef.current = true;
      setAtBottom(true);
      setUnreadCount(0);
    } else if (
      stickRef.current &&
      !hasChatSelectionInside(el) &&
      Date.now() >= userWheelUpUntilRef.current &&
      Date.now() >= smoothScrollUntilRef.current
    ) {
      clampAndPinBottom(el, hasAnyRows || agent.status === "working" || reconciled.awaitingReply || sending);
    } else {
      // Restore reading anchor BEFORE overscroll clamping so shrinking scrollHeight on WKWebView never wipes readingAnchorRef.
      syncReadingPosition(el);
      if (computeOverscrollPastBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight) > CHAT_USER_SCROLL_UP_SLOP_PX) {
        markProgrammaticScroll();
        el.scrollTop = computeClampedBottomScrollTop(el.scrollHeight, el.clientHeight);
        programmaticScrollTopRef.current = el.scrollTop;
        prevScrollTopRef.current = el.scrollTop;
        syncReadingPosition(el, true);
      }
    }
    if (shouldAutoFillOlderHistory({ visible, activeMode, hasActiveSub: Boolean(activeSub), isPlainShellChat, initialPositioned: initialPositionedRef.current, olderCursor: olderCursorRef.current ?? olderCursor, loadingOlder: loadingOlder || loadingOlderRef.current, inFlight: inFlightCursorRef.current !== null, loadOlderError, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, autoFillCount: autoFillCountRef.current, loadedEventCount: eventsLenRef.current, visibleRowCount: foldedRows.length, maxAutoFillCount: autoFillCountRef.current < 3 || foldedRows.length <= 3 ? CHAT_AUTO_FILL_MAX_ROUNDS : 3 })) {
      void loadOlderEvents({ autoFill: true });
    } else if (initialPositionedRef.current && hasAnyRows && !loadingOlder) {
      let gapRaf = 0;
      const gapTimer = window.setTimeout(() => {
        gapRaf = requestAnimationFrame(() => {
          gapRaf = 0;
          const cur = chatScrollRef.current;
          if (cur && cur.clientHeight > 0) {
            const overscroll = computeOverscrollPastBottomPx(cur.scrollTop, cur.scrollHeight, cur.clientHeight);
            if (overscroll > CHAT_USER_SCROLL_UP_SLOP_PX) {
              clampAndPinBottom(cur, true);
            } else if (
              stickRef.current &&
              !hasChatSelectionInside(cur) &&
              Date.now() >= smoothScrollUntilRef.current &&
              Date.now() >= userWheelUpUntilRef.current
            ) {
              const dist = Math.max(0, cur.scrollHeight - cur.scrollTop - cur.clientHeight);
              if (dist > 0) clampAndPinBottom(cur, true);
            }
          }
          measureAndReportChatLayoutGapRef.current();
        });
      }, CHAT_LAYOUT_GAP_SETTLE_DELAY_MS);
      return () => {
        window.clearTimeout(gapTimer);
        if (gapRaf) cancelAnimationFrame(gapRaf);
      };
    }
  }, [
    activeMode,
    activeSub,
    agent.status,
    captured,
    chatDisplayMode,
    activeChatMatch,
    reader,
    readingPlan,
    foldedRows,
    page,
    hasAnyRenderedRows,
    hasChatSelectionInside,
    syncReadingPosition,
    isPlainShellChat,
    loadOlderError,
    loadOlderEvents,
    loadingOlder,
    olderCursor,
    reconciled.awaitingReply,
    reconciled.unmatched.length,
    sending,
    shellChat,
    terminalQueuedItems.length,
    visible,
  ]);

  const chatScrollRafRef = useRef<number>(0);
  const runChatScroll = useCallback(() => {
    if (!visibleRef.current || activeMode !== "chat") return;
    const el = chatScrollRef.current;
    if (!el || el.clientHeight <= 0) return;
    const userInput = historyInputRef.current;
    historyInputRef.current = false;
    syncReadingPosition(el);
    const top = el.scrollTop;
    const prevTop = prevScrollTopRef.current;
    prevScrollTopRef.current = top;
    const isProgrammaticScroll =
      Date.now() < programmaticScrollUntilRef.current && !userInput && Date.now() >= userWheelUpUntilRef.current;
    const isPureProgrammaticEcho = isPureProgrammaticScrollEcho(isProgrammaticScroll, top, programmaticScrollTopRef.current);
    if (!isPureProgrammaticEcho) programmaticScrollTopRef.current = null;
    if (!isPureProgrammaticEcho && Math.abs(top - prevTop) > CHAT_USER_SCROLL_UP_SLOP_PX) reader.moved();
    if (peerExpandAnchorRef.current?.locked) {
      if (userInput && Math.abs(top - prevTop) > CHAT_USER_SCROLL_UP_SLOP_PX) {
        peerExpandAnchorRef.current = null;
      } else {
        stickRef.current = false;
        syncReadingPosition(el, true);
        setAtBottom(false);
        return;
      }
    }
    const verdict = reconcilePinnedChatScroll({
      prevStickToBottom: stickRef.current,
      prevScrollTop: prevTop,
      scrollTop: top,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasPrependAnchor: false,
      hasSelectionInside: hasChatSelectionInside(el),
      userScrollingUp: Date.now() < userWheelUpUntilRef.current,
      smoothScrollInFlight: Date.now() < smoothScrollUntilRef.current,
      programmaticScroll: isProgrammaticScroll,
      source: "scroll",
    });
    if (verdict.shouldPinToBottom) {
      clampAndPinBottom(el, true);
    } else if (computeOverscrollPastBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight) > CHAT_USER_SCROLL_UP_SLOP_PX) {
      clampAndPinBottom(el, true);
    }
    stickRef.current = verdict.nextStickToBottom;
    syncReadingPosition(el, true);
    setAtBottom(verdict.nextStickToBottom);
    if (verdict.nextStickToBottom) { reader.forget(); setUnreadCount(0); }
    if (!verdict.nextStickToBottom && !isPureProgrammaticEcho) shift(el);
    if (
      !activeSub &&
      !isPlainShellChat &&
      initialPositionedRef.current &&
      olderCursor &&
      !loadingOlder &&
      !loadOlderError &&
      shouldPageHistory(top, prevTop, verdict.nextStickToBottom, userInput)
    ) {
      void loadOlderEvents();
    }
  }, [shift, reader, activeMode, activeSub, hasChatSelectionInside, isPlainShellChat, loadOlderError, loadOlderEvents, loadingOlder, olderCursor, syncReadingPosition]);

  const onChatScroll = useCallback(() => {
    const el = chatScrollRef.current;
    if (el && (before.current || after.current) && isSpacerIntersectingViewport(el.getBoundingClientRect(), before.current?.getBoundingClientRect(), after.current?.getBoundingClientRect())) {
      if (chatScrollRafRef.current) { cancelAnimationFrame(chatScrollRafRef.current); chatScrollRafRef.current = 0; }
      runChatScroll();
      return;
    }
    if (chatScrollRafRef.current) return;
    chatScrollRafRef.current = requestAnimationFrame(() => {
      chatScrollRafRef.current = 0;
      runChatScroll();
    });
  }, [after, before, runChatScroll]);

  useEffect(() => {
    const colEl = chatColumnRef.current;
    const scrollEl = chatScrollRef.current;
    if (!visible || activeMode !== "chat" || !colEl || !scrollEl || typeof ResizeObserver === "undefined" || !chatVisited) return;
    let rafId = 0;
    const syncPinnedBottomNow = () => {
      if (!visibleRef.current || activeMode !== "chat") return;
      const el = chatScrollRef.current;
      if (!el || el.clientHeight <= 0) return;
      if (!initialPositionedRef.current && hasAnyRenderedRowsRef.current) {
        clampAndPinBottom(el, true);
        initialPositionedRef.current = true;
        stickRef.current = true;
        setAtBottom(true);
        setUnreadCount(0);
        return;
      }
      syncReadingPosition(el);
      const verdict = reconcilePinnedChatScroll({
        prevStickToBottom: stickRef.current,
        prevScrollTop: prevScrollTopRef.current,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        hasPrependAnchor: false,
        hasSelectionInside: hasChatSelectionInside(el),
        userScrollingUp: Date.now() < userWheelUpUntilRef.current,
        smoothScrollInFlight: Date.now() < smoothScrollUntilRef.current,
        programmaticScroll: Date.now() < programmaticScrollUntilRef.current && Date.now() >= userWheelUpUntilRef.current,
        source: "resize",
      });
      if (verdict.nextStickToBottom !== stickRef.current) {
        stickRef.current = verdict.nextStickToBottom;
        setAtBottom(verdict.nextStickToBottom);
      }
      if (verdict.shouldPinToBottom) {
        clampAndPinBottom(el, true);
      } else if (computeOverscrollPastBottomPx(el.scrollTop, el.scrollHeight, el.clientHeight) > CHAT_USER_SCROLL_UP_SLOP_PX) {
        clampAndPinBottom(el, true);
      }
    };
    const ro = new ResizeObserver(() => {
      if (typeof isSplitMotionActive === "function" && isSplitMotionActive()) return;
      // Pin streams and restore history reading anchors before paint (windowed rows have content-visibility: visible).
      if (stickRef.current || !initialPositionedRef.current) syncPinnedBottomNow();
      else if (typeof syncReadingPosition === "function" && visibleRef.current && activeMode === "chat" && chatScrollRef.current && chatScrollRef.current.clientHeight > 0) syncReadingPosition(chatScrollRef.current);
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!visibleRef.current || activeMode !== "chat") return;
        const el = chatScrollRef.current;
        if (!el || el.clientHeight <= 0) return;
        if (el.clientHeight > lastObservedClientHeightRef.current + 24) {
          // Viewport grew taller (e.g. window maximized or split pane closed): allow autoFill to refill.
          autoFillCountRef.current = 0;
        }
        lastObservedClientHeightRef.current = el.clientHeight;
        syncPinnedBottomNow();
        if (shouldAutoFillOlderHistory({ visible: visibleRef.current, activeMode, hasActiveSub: activeSubRef.current, isPlainShellChat: isPlainShellChatRef.current, initialPositioned: initialPositionedRef.current, olderCursor: olderCursorRef.current, loadingOlder: loadingOlderRef.current, inFlight: typeof inFlightCursorRef !== "undefined" ? inFlightCursorRef.current !== null : false, loadOlderError: loadOlderErrorRef.current, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, autoFillCount: autoFillCountRef.current, loadedEventCount: typeof eventsLenRef !== "undefined" ? eventsLenRef.current : 0, visibleRowCount: typeof foldedRowsLenRef !== "undefined" ? foldedRowsLenRef.current : undefined })) {
          void loadOlderEventsRef.current({ autoFill: true });
          return;
        }
        measureAndReportChatLayoutGapRef.current();
      });
    });
    ro.observe(colEl);
    ro.observe(scrollEl);
    return () => {
      ro.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [activeMode, chatVisited, hasChatSelectionInside, syncReadingPosition, visible]);

  useLayoutEffect(() => () => {
    if (chatScrollRafRef.current) cancelAnimationFrame(chatScrollRafRef.current);
    chatScrollRafRef.current = 0;
  }, [reader]);

  const closeUsageView = useCallback(() => {
    setUsageOpen(false);
    setUsageAnchorEl(null);
    setUsageAnchorRect(null);
  }, []);

  useEffect(() => {
    if (usageOpen && shellOverlayBlocksUsage) {
      closeUsageView();
    }
  }, [closeUsageView, shellOverlayBlocksUsage, usageOpen]);

  useEffect(() => {
    if (!usageOpen || typeof window === "undefined") return;
    const onQuotaOverlayOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<{ source?: string; ownerId?: string } | undefined>).detail;
      if (detail?.source !== "usage-card" || (detail.ownerId && detail.ownerId !== usageOverlayOwnerId)) {
        closeUsageView();
      }
    };
    window.addEventListener("pocket:quota-overlay-open", onQuotaOverlayOpen);
    return () => window.removeEventListener("pocket:quota-overlay-open", onQuotaOverlayOpen);
  }, [closeUsageView, usageOpen, usageOverlayOwnerId]);

  const resolvePaneTopAnchorRect = useCallback((): UsageAnchorRect | null => {
    const r = panelRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
    const right = Math.max(r.left + TERMINAL_USAGE_FALLBACK_ANCHOR_INSET_PX, r.right - TERMINAL_USAGE_FALLBACK_ANCHOR_INSET_PX);
    const width = Math.min(TERMINAL_USAGE_FALLBACK_ANCHOR_WIDTH_PX, Math.max(1, right - r.left));
    return {
      left: right - width,
      top: r.top,
      right,
      bottom: r.top + TERMINAL_USAGE_FALLBACK_ANCHOR_HEIGHT_PX,
      width,
      height: TERMINAL_USAGE_FALLBACK_ANCHOR_HEIGHT_PX,
    };
  }, []);

  const openUsageView = useCallback(
    (anchor?: { anchorEl?: HTMLElement | null; anchorRect?: UsageAnchorRect | null } | null) => {
      const reqKey = agent.key;
      const isTermMode = activeModeRef.current === "term";
      let resolvedAnchorEl: HTMLElement | null = anchor?.anchorEl ?? null;
      if (!resolvedAnchorEl && isTermMode && panelRef.current) {
        resolvedAnchorEl =
          panelRef.current.closest(".v3-pane")?.querySelector<HTMLElement>('[data-testid="pane-head-quota-chip"]') ??
          panelRef.current.querySelector<HTMLElement>('[data-testid="standalone-header-quota-chip"]') ??
          null;
      }
      let resolvedAnchorRect: UsageAnchorRect | null = anchor?.anchorRect ?? null;
      if (!resolvedAnchorRect && resolvedAnchorEl?.isConnected) {
        const r = resolvedAnchorEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          resolvedAnchorRect = {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          };
        }
      }
      if (!resolvedAnchorRect && isTermMode) {
        resolvedAnchorRect = resolvePaneTopAnchorRect();
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("pocket:quota-overlay-open", {
            detail: { source: "usage-card", ownerId: usageOverlayOwnerId },
          }),
        );
      }
      setUsageAnchorEl(resolvedAnchorEl);
      setUsageAnchorRect(resolvedAnchorRect);
      setUsageOpen(true);
      setUsageLoading(true);
      setUsageError(null);
      const request = usageRequests.start(reqKey, false)!;
      void rpcCall(agent.deviceId, "agent.usage", { agent: reqKey })
        .then((res) => { if (request.current()) commitUsageReport(reqKey, res, false); })
        .catch((e) => {
          if (request.current() && activeAgentKeyRef.current === reqKey) {
            setUsageError((e as Error).message || "读取用量统计失败");
          }
        })
        .finally(() => {
          if (request.finish() && activeAgentKeyRef.current === reqKey) {
            setUsageLoading(false);
          }
        });
    },
    [agent.deviceId, agent.key, usageRequests, commitUsageReport, resolvePaneTopAnchorRect, usageOverlayOwnerId],
  );

  const runModelOrThinkingSwitch = useCallback(
    async (opts: { modelId?: string; thinkingLevel?: string }) => {
      if (switchingModelRef.current) return;
      if (!pendingSwitch && isModelSelectionCurrent(opts, {
        currentModel: effectiveModel,
        currentThinking: modelMeta.loaded ? modelMeta.currentThinking : (modelMeta.currentThinking || agent.thinkingLevel),
      })) return;
      if (pendingSwitch && !pendingSwitch.failure && isModelSelectionCurrent(opts, {
        currentModel: pendingSwitch.modelId, currentThinking: pendingSwitch.thinkingLevel,
      })) return;
      const modelId = opts.modelId?.trim() || undefined;
      let thinkingLevel = opts.thinkingLevel?.trim().toLowerCase() || undefined;
      if (!modelId && !thinkingLevel) return;

      if (!thinkingLevel && modelId) {
        const targetLevels = resolveThinkingLevelsForModel(
          { harness: agent.harness, models: modelMeta.models ?? [], currentModel: modelId, modelRoles: modelMeta.modelRoles, hasReasoningEvents },
          modelId,
        );
        const remembered = getRememberedModelEffort(modelId, targetLevels);
        if (remembered) thinkingLevel = remembered;
      }

      const labelDesc = modelId && thinkingLevel ? `${modelId} · ${formatEffortLabel(thinkingLevel)}` : modelId || `思考等级 ${formatEffortLabel(thinkingLevel)}`;
      const plan = buildHarnessSwitchCommands(agent.harness, { modelId, thinkingLevel });
      const codex = normalizeSwitchHarness(agent.harness) === "codex";
      if (isTurnBusy) {
        schedulePendingModelSwitch(agent, { modelId, thinkingLevel, label: labelDesc }, modelMeta);
        return;
      }
      if (codex && (thinkingLevel || pendingSwitch)) {
        const queued = schedulePendingModelSwitch(agent, { modelId, thinkingLevel, label: labelDesc }, modelMeta);
        if (queued) drainAgentQueueIfReady(agent);
        if (!queued && thinkingLevel === "persistent") toast("待切换的模型不支持持续模式", true);
        return;
      }

      stickRef.current = true;
      setAtBottom(true);
      cancelPendingModelSwitch(agent.key);
      logAction("model", "model.switch", { harness: agent.harness, hasModel: Boolean(modelId), hasThinking: Boolean(thinkingLevel) });
      const seq = ++modelSwitchSeq.current;
      modelSwitchRefresher.clear();
      switchingModelRef.current = true;
      setSwitchingModel(true);
      setSending(true);
      const refreshModelsFresh = (keepOverride = false) => {
        readCoalescer.clearMethod(agent.deviceId, "agent.models");
        modelMetaRefreshRef.current(keepOverride ? { keepOverride: true } : undefined);
      };
      try {
        const res = (await rpcCall(agent.deviceId, "agent.setModel", {
          agent: agent.key, target: codexSwitchTarget(agent),
          ...(modelId ? { modelId } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
        }, AGENT_SET_MODEL_RPC_TIMEOUT_MS)) as ModelSwitchRpcResponse;
        if (seq !== modelSwitchSeq.current) return;
        const switchReq = { modelId: modelId ?? (codex ? modelMeta.currentModel : undefined), thinkingLevel };
        const outcome = resolveModelSwitchOutcome(switchReq, res, labelDesc);
        showModelSwitchBadge(outcome.status, outcome.badgeLabel);
        if (!isModelSwitchConfirmed(switchReq, res) && !outcome.shouldApplyOverride) {
          if (outcome.shouldScheduleRefresh) {
            modelSwitchRefresher.schedule(refreshModelsFresh, () => seq === modelSwitchSeq.current);
          } else {
            clearModelMetaOverride();
          }
          toast(outcome.toastText, outcome.isError);
          return;
        }
        if (outcome.shouldApplyOverride) {
          if (outcome.appliedModel || outcome.appliedEffort) {
            applyModelMetaOverride({
              ...(outcome.appliedModel ? { currentModel: outcome.appliedModel } : {}),
              ...(outcome.appliedEffort ? { currentThinking: outcome.appliedEffort } : {}),
            });
          } else {
            clearModelMetaOverride();
          }
          const confirmedEffort = outcome.appliedEffort || (outcome.status === "confirmed" ? thinkingLevel : undefined);
          if (confirmedEffort) rememberModelEffort(outcome.appliedModel ?? modelId ?? effectiveModel, confirmedEffort);
          refreshModelsFresh(true);
        } else {
          clearModelMetaOverride();
        }
        toast(outcome.toastText, outcome.isError);
      } catch (e) {
        if (seq !== modelSwitchSeq.current) return;
        const err = e as { code?: string; message?: string };
        if (isModelSwitchTimeoutError(e)) {
          readCoalescer.clearMethod(agent.deviceId, "agent.models");
          const rec = await reconcileModelSwitchAfterTimeout({
            requested: { modelId: modelId ?? (codex ? modelMeta.currentModel : undefined), thinkingLevel },
            fetchModels: () => rpcCall(agent.deviceId, "agent.models", { agent: agent.key }),
          });
          if (seq !== modelSwitchSeq.current) return;
          if (rec.outcome === "confirmed") {
            syncModelMetaFetched(rec.observed);
            applyModelMetaOverride({ ...(rec.observed.currentModel ? { currentModel: rec.observed.currentModel } : {}), ...(rec.observed.currentThinking ? { currentThinking: rec.observed.currentThinking } : {}) });
            const confirmedEffort = rec.observed.currentThinking || thinkingLevel;
            if (confirmedEffort) rememberModelEffort(rec.observed.currentModel ?? modelId ?? effectiveModel, confirmedEffort);
            showModelSwitchBadge("confirmed", "已确认");
            toast(`已确认切换：${labelDesc}`);
          } else {
            modelSwitchRefresher.schedule(refreshModelsFresh, () => seq === modelSwitchSeq.current);
            showModelSwitchBadge("dispatched_unconfirmed", "已发送 · 待终端确认");
            toast(rec.notice);
          }
          return;
        }
        if (!codex && err?.code === "unsupported" && plan.commands.length > 0) {
          try {
            for (const cmd of plan.commands) {
              await rpcCall(agent.deviceId, "terminal.send", { agent: agent.key, text: cmd, enter: true, ...(!isPlainShellChat ? { requireAgent: true } : {}) });
            }
            clearModelMetaOverride();
            modelSwitchRefresher.schedule(refreshModelsFresh, () => seq === modelSwitchSeq.current);
            showModelSwitchBadge("dispatched_unconfirmed", "已发送 · 待终端确认");
            toast("已发送 · 待终端确认");
          } catch (fallbackErr) {
            clearModelMetaOverride();
            showModelSwitchBadge("failed", "切换失败");
            toast(formatModelSwitchReason((fallbackErr as Error).message) || "切换失败", true);
          }
        } else {
          clearModelMetaOverride();
          showModelSwitchBadge("failed", "切换失败");
          toast(formatModelSwitchReason(err?.message) || "切换失败", true);
        }
      } finally {
        if (seq === modelSwitchSeq.current) {
          switchingModelRef.current = false;
          setSwitchingModel(false);
          setSending(false);
        }
      }
    },
    [agent, applyModelMetaOverride, clearModelMetaOverride, effectiveModel, hasReasoningEvents, isPlainShellChat, isTurnBusy, modelMeta, modelSwitchRefresher, pendingSwitch, showModelSwitchBadge, syncModelMetaFetched, toast],
  );

  const applyModelSwitch = useCallback(
    (modelId: string) => {
      void runModelOrThinkingSwitch({ modelId });
    },
    [runModelOrThinkingSwitch],
  );

  const applyThinkingSwitch = useCallback(
    (thinkingLevel: string, effortModelId?: string) => {
      void runModelOrThinkingSwitch({ ...(effortModelId ? { modelId: effortModelId } : {}), thinkingLevel });
    },
    [runModelOrThinkingSwitch],
  );

  const applyRoleModelSwitch = useCallback(
    async (slot: OmpModelRole, modelId: string) => {
      const clean = modelId.trim();
      if (!clean || modelMeta.modelRoles?.[slot] === clean) return;
      try {
        const res = await updateAgentRoleModel(agent, slot, clean);
        if (res.modelRoles) {
          applyModelMetaOverride({ modelRoles: res.modelRoles });
        }
        toast(res.note || `已更新 OMP 角色 ${slot} -> ${clean}`);
      } catch (e) {
        toast((e as Error).message || `更新角色 ${slot} 失败`, true);
      }
    },
    [agent, applyModelMetaOverride, modelMeta.modelRoles, toast],
  );

  const onModelsLoaded = useCallback((res: AgentModelsResult) => {
    syncModelMetaFetched(res);
    if (res.modelRoles) applyModelMetaOverride({ modelRoles: res.modelRoles });
  }, [syncModelMetaFetched, applyModelMetaOverride]);

  const runBtwQuestion = useCallback(
    async (question: string) => {
      const targetKey = agent.key;
      const turnId = `btw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const pendingTurn: BtwTurn = {
        id: turnId,
        question,
        status: "loading",
        createdAt: Date.now(),
      };
      setBtwTurnsByAgent((prev) => ({
        ...prev,
        [targetKey]: [...(prev[targetKey] ?? []).slice(-5), pendingTurn],
      }));
      try {
        const res = await executeAgentBtw(agent, question, {
          onStream: (partialAnswer, streamModel) => {
            setBtwTurnsByAgent((prev) => {
              const list = prev[targetKey];
              if (!list?.some((t) => t.id === turnId)) return prev;
              return {
                ...prev,
                [targetKey]: list.map((t) =>
                  t.id === turnId
                    ? {
                        ...t,
                        status: "streaming",
                        answer: partialAnswer,
                        ...(streamModel ? { model: streamModel } : {}),
                      }
                    : t,
                ),
              };
            });
          },
        });
        setBtwTurnsByAgent((prev) => {
          const list = prev[targetKey];
          if (!list?.some((t) => t.id === turnId)) return prev;
          return {
            ...prev,
            [targetKey]: list.map((t) =>
              t.id === turnId
                ? { ...t, status: "done", answer: res.answer, model: res.model, durationMs: res.durationMs }
                : t,
            ),
          };
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "旁路提问失败");
        setBtwTurnsByAgent((prev) => {
          const list = prev[targetKey];
          if (!list?.some((t) => t.id === turnId)) return prev;
          return {
            ...prev,
            [targetKey]: list.map((t) =>
              t.id === turnId ? { ...t, status: "error", error: msg } : t,
            ),
          };
        });
        toast(msg, true);
      }
    },
    [agent, toast],
  );

  const prevComposerInputRef = useRef(composerInputValue);
  const lastRenderedComposerInputRef = useRef(composerInputValue);
  if (lastRenderedComposerInputRef.current !== composerInputValue) {
    lastRenderedComposerInputRef.current = composerInputValue;
    prevComposerInputRef.current = composerInputValue;
  }

  const reconcileComposerAttachments = useCallback(
    (prevInput: string, nextInput: string, extraProtectedTokens?: readonly string[]) => {
      const current = attachmentsRef.current;
      if (current.length === 0 || prevInput === nextInput) return;
      let pendingTokens: Set<string> | undefined;
      if (pendingAttTokensRef.current.length > 0 || (extraProtectedTokens && extraProtectedTokens.length > 0)) {
        pendingTokens = new Set<string>();
        for (const batch of pendingAttTokensRef.current) {
          for (const tok of batch.tokens) pendingTokens.add(tok);
        }
        if (extraProtectedTokens) {
          for (const tok of extraProtectedTokens) pendingTokens.add(tok);
        }
      }
      const { kept, removed } = reconcileAttachmentsWithComposerText(prevInput, nextInput, current, pendingTokens);
      if (removed.length === 0) return;
      for (const att of removed) {
        revokeAttachment(att);
      }
      attachmentsRef.current = kept;
      setAttachments(kept);
    },
    [setAttachments],
  );

  const lastSendRef = useRef<{ sig: string; at: number } | null>(null);
  const submitComposerRef = useRef<(overrideText?: string) => void>(() => {});
  const steerComposerRef = useRef<() => void>(() => {});
  const composerSelectionEpochRef = useRef(0);
  const composer = useComposerInput(
    composerInputValue,
    () => submitComposerRef.current(),
    isTurnBusy && !isBtwDraft ? () => steerComposerRef.current() : undefined,
    (composing) => {
      composerComposingRef.current = composing;
      compHadChipRef.current = composing ? Boolean(leadingSlash) : null;
      setComposerComposing(composing);
    },
    (nextInputVal, inputType) => {
      composerSelectionEpochRef.current += 1;
      const prevInputVal = prevComposerInputRef.current;
      prevComposerInputRef.current = nextInputVal;
      if (!composerComposingRef.current) {
        reconcileComposerAttachments(prevInputVal, nextInputVal);
      }
      resetPromptHistoryBrowse();
      setSlashDismissedFor(null);
      if (leadingSlash) {
        const replacedWholeVisible =
          inputType === "insertFromPaste" &&
          prevInputVal.trim().length > 0 &&
          nextInputVal.trim().length > 0 &&
          !nextInputVal.includes(prevInputVal) &&
          (!prevInputVal[0] || nextInputVal[0] !== prevInputVal[0]);
        if (replacedWholeVisible) {
          setText(nextInputVal);
        } else {
          setText(`${leadingSlash.rawToken}${leadingSlash.separator}${nextInputVal}`);
        }
      } else {
        if (nextInputVal.startsWith("/") && modelMenuMode) setModelMenuMode(null);
        setText(nextInputVal);
      }
    },
  );

  const readComposerFullText = () =>
    leadingSlash ? `${leadingSlash.rawToken}${leadingSlash.separator}${composer.readValue()}` : composer.readValue();

  const buildSendOptions = () => {
    const pinnedTarget = getRestoredComposerDraftTarget(agent.key);
    const coldEmpty = foldedRows.length === 0 && (chatInitialLoading || chatBindingSession);
    if (coldEmpty) {
      return { harness: agent.harness, ...(pinnedTarget ? { target: pinnedTarget } : {}) };
    }
    return {
      harness: agent.harness,
      ...(pinnedTarget ? { target: pinnedTarget } : {}),
      seenUserRowIds: foldedRows.filter((r) => r.kind === "user").map((r) => r.id),
      baselineRowIds: foldedRows.map((r) => r.id),
    };
  };

  const clearComposerInputOnly = (isOverride: boolean) => {
    if (isOverride) return;
    prevComposerInputRef.current = "";
    composerPointerDownRef.current = false;
    composerPointerSelectRef.current = false;
    composerLastCaretRef.current = null;
    resetPromptHistoryBrowse();
    setText("");
    composer.clearValue();
    setChipDismissedPrefix(null);
  };

  const clearComposerDraftFull = (isOverride: boolean, revoke = false) => {
    if (isOverride) return;
    prevComposerInputRef.current = "";
    pendingAttTokensRef.current = [];
    attachmentsRef.current = [];
    composerPointerDownRef.current = false;
    composerPointerSelectRef.current = false;
    composerLastCaretRef.current = null;
    resetPromptHistoryBrowse();
    clearComposerDraft(agent.key, { revoke });
    clearRestoredComposerDraftTarget(agent.key);
    setTextState("");
    composer.clearValue();
    setAttachmentsState([]);
    setChipDismissedPrefix(null);
  };

  const handleClassifiedSlash = (
    rawInput: string,
    mode: "submit" | "steer" | "interrupt",
    staged: StagedAttachment[],
    isOverride: boolean,
  ): { handled: boolean; text: string } => {
    let normalized = rawInput;
    if (!agent.isShell && !activeSub && normalized.startsWith("\\")) {
      normalized = normalizeLeadingBackslashCommand(normalized, [...allSlashCommands, ...BUILTIN_SLASH]);
    }

    if (agent.isShell || activeSub) {
      return { handled: false, text: normalized };
    }

    // Client-side `/resume [query]` fast page resume: never forwards raw `/resume` to PTY.
    if (staged.length === 0) {
      const quickResume = parseQuickResumeCommand(normalized);
      if (quickResume) {
        if (!isOverride) recordComposerHistory(agent.key, normalized);
        clearComposerInputOnly(isOverride);
        const hostName = liveStore.get().devices[agent.deviceId]?.name;
        openRecoveryModal({
          hostId: agent.deviceId,
          hostName,
          cwd: agent.cwd,
          harness: agent.harness,
          initialQuery: quickResume.query,
          agentKey: agent.key,
          localId: agent.source === "hc" ? agent.localId : undefined,
          space: agentSpace(agent) || undefined,
          agentTitle: agentTitle(agent),
          agentStatus: agent.status,
          currentSessionKey: agent.sessionKey,
          source: "slash_resume",
        });
        return { handled: true, text: normalized };
      }

      const quickRewind = parseQuickRewindCommand(normalized);
      if (quickRewind) {
        if (isTurnBusy) {
          toast("Agent 正在运行当前轮，请等待完成或先停止后再回退", true);
          return { handled: true, text: normalized };
        }
        if (!isOverride) recordComposerHistory(agent.key, normalized);
        clearComposerInputOnly(isOverride);
        const matched = resolveRewindTurnTarget(rewindTurns, quickRewind.args);
        handleRewindToMessage(matched.turn?.eventId, matched.filterQuery);
        return { handled: true, text: normalized };
      }
    }

    const action = classifySlashAction(normalized, agent.harness, {
      hasAttachments: staged.length > 0,
      hasThinkingLevels: effectiveThinkingLevels.length > 0,
    });
    if (!action) {
      return { handled: false, text: normalized };
    }

    if (action.actionKind === "side_channel" && staged.length === 0) {
      const question = action.args.trim();
      if (!question) {
        toast("请在 /btw 后输入旁路提问内容", true);
        if (!isOverride && !text.startsWith("/btw ")) {
          composer.applyValue("/btw ", 5, true);
          setText("/btw ");
        }
        requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
        return { handled: true, text: normalized };
      }
      if (!isOverride) recordComposerHistory(agent.key, normalized);
      clearComposerDraftFull(isOverride, false);
      void runBtwQuestion(question);
      requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
      return { handled: true, text: normalized };
    }

    if (action.actionKind === "local_ui" && staged.length === 0) {
      if (!isOverride) recordComposerHistory(agent.key, normalized);
      clearComposerInputOnly(isOverride);
      if (action.command === "/usage" || action.command === "/usage-limits") {
        openUsageView();
      } else if (action.command === "/model" || action.command === "/models" || action.command === "/switch") {
        const isOmpRoleCmd = normalizeSwitchHarness(agent.harness) === "omp" && action.command !== "/switch";
        setModelMenuOmpTab(isOmpRoleCmd ? "roles" : "session");
        setModelMenuMode("model");
      } else {
        setModelMenuMode("thinking");
      }
      return { handled: true, text: normalized };
    }

    if (action.actionKind === "model_switch" && staged.length === 0) {
      const sw = parseModelSwitchText(normalized);
      if (sw && (sw.model || sw.thinking)) {
        const argTokens = normalized.trim().split(/\s+/).slice(1);
        const embeddedEffortOnly =
          Boolean(sw.model && sw.thinking) &&
          argTokens.length === 1 &&
          stripModelEffortSuffix(sw.model!) !== sw.model;
        if (!isOverride) recordComposerHistory(agent.key, normalized);
        clearComposerDraftFull(isOverride, false);
        void runModelOrThinkingSwitch({
          modelId: sw.model,
          thinkingLevel: embeddedEffortOnly ? undefined : sw.thinking,
        });
        requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
        return { handled: true, text: normalized };
      }
    }

    if (action.actionKind === "session_reset" && staged.length === 0) {
      if (!isOverride) recordComposerHistory(agent.key, normalized);
      clearComposerDraftFull(isOverride, false);
      stickRef.current = true;
      setAtBottom(true);
      logAction("chat", "chat.slash_reset", { command: action.command, mode });
      if (isTurnBusy && mode !== "interrupt") {
        enqueuePrompt(agent, normalized, []);
        toast(
          mode === "steer"
            ? "斜杠命令不支持中途注入，已排队待本轮结束后清空上下文"
            : "本轮结束后将清空上下文",
        );
        requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
        return { handled: true, text: normalized };
      }
      setSending(true);
      void (async () => {
        try {
          if (mode === "interrupt" && isTurnBusy) {
            await rpcCall(agent.deviceId, "terminal.interrupt", { agent: agent.key }).catch(() => {});
            await new Promise((r) => window.setTimeout(r, 120));
          }
          const res = await rpcCall(agent.deviceId, "terminal.send", {
            agent: agent.key,
            text: normalized,
            enter: true,
            ...(!isPlainShellChat ? { requireAgent: true } : {}),
          });
          performCleanSessionReset({
            agentKey: agent.key,
            command: action.command,
            boundaryTs: res.commandEffect?.boundaryTs || Date.now(),
            nextSessionKey: res.commandEffect?.nextSessionKey ?? null,
            notice: res.commandEffect?.notice,
            program,
          });
        } catch (e) {
          toast((e as Error).message || "清空会话失败", true);
        } finally {
          setSending(false);
        }
      })();
      requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
      return { handled: true, text: normalized };
    }

    if (mode === "steer" && isTurnBusy && action.blocksSteer) {
      if (!isOverride) recordComposerHistory(agent.key, normalized);
      enqueuePrompt(agent, normalized, staged);
      clearComposerDraftFull(isOverride, false);
      stickRef.current = true;
      setAtBottom(true);
      toast("斜杠命令暂不支持中途注入，已加入本轮后排队");
      requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
      return { handled: true, text: normalized };
    }

    return { handled: false, text: normalized };
  };

  const submitComposer = (overrideText?: string) => {
    cancelPendingAutoResume();
    const isOverride = overrideText !== undefined;
    const initialRaw = (overrideText ?? readComposerFullText()).trim();
    const staged = isOverride ? [] : attachments;
    const now = Date.now();
    const sig = `${agent.key}\0${initialRaw}\0${staged.length}`;
    if (!initialRaw && staged.length === 0) return;
    if (lastSendRef.current && lastSendRef.current.sig === sig && now - lastSendRef.current.at < 400) return;

    const slashOutcome = handleClassifiedSlash(initialRaw, "submit", staged, isOverride);
    if (slashOutcome.handled) {
      lastSendRef.current = { sig, at: now };
      return;
    }
    const raw = slashOutcome.text;

    if (isTurnBusy) {
      if (!isOverride && raw) recordComposerHistory(agent.key, raw);
      enqueuePrompt(agent, raw, staged);
      lastSendRef.current = { sig, at: now };
      clearComposerDraftFull(isOverride, false);
      stickRef.current = true;
      setAtBottom(true);
      logAction("chat", "chat.send", {
        slash: raw.startsWith("/"),
        chars: raw.length,
        files: staged.length,
      });
      requestAnimationFrame(() => {
        scrollToBottom(false);
        composer.textareaRef.current?.focus({ preventScroll: true });
      });
      return;
    }

    if (shouldQueueChatPrompt(isTurnBusy, chatQueueStore.get().pendingSwitchByAgent[agent.key])) {
      if (!isOverride && raw) recordComposerHistory(agent.key, raw);
      enqueuePrompt(agent, raw, staged);
      lastSendRef.current = { sig, at: now };
      clearComposerDraftFull(isOverride, false);
      stickRef.current = true;
      setAtBottom(true);
      logAction("chat", "chat.send", {
        slash: raw.startsWith("/"),
        chars: raw.length,
        files: staged.length,
      });
      requestAnimationFrame(() => {
        scrollToBottom(false);
        composer.textareaRef.current?.focus({ preventScroll: true });
      });
      return;
    }

    const pinnedTarget = !isOverride ? getRestoredComposerDraftTarget(agent.key) : undefined;
    if (pinnedTarget) {
      const targetCheck = verifyDesktopLiveTarget(pinnedTarget, agent, true, { requireOnline: false });
      if (!targetCheck.ok) {
        toast(targetCheck.reason || "原会话已切换或未就绪，已保留草稿未发送", true);
        return;
      }
    }

    const prevOutgoing = chatQueueStore.get().outgoingByAgent[agent.key];
    const prevLastId = prevOutgoing?.[prevOutgoing.length - 1]?.id;
    const sendPromise = sendPromptNow(agent, raw, staged, "auto", buildSendOptions());
    if (!didAcceptOutgoingSend(agent.key, prevOutgoing, prevLastId)) {
      return;
    }
    if (!isOverride && raw) recordComposerHistory(agent.key, raw);
    lastSendRef.current = { sig, at: now };
    clearComposerDraftFull(isOverride, false);
    stickRef.current = true;
    setAtBottom(true);
    logAction("chat", "chat.send", {
      slash: raw.startsWith("/"),
      chars: raw.length,
      files: staged.length,
    });
    setSending(true);
    void sendPromise
      .then((ok) => {
        if (!ok) {
          const list = chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i]?.state === "failed" && list[i]?.error) {
              toast(list[i]!.error!, true);
              break;
            }
          }
        }
      })
      .finally(() => setSending(false));
    requestAnimationFrame(() => scrollToBottom(false));
  };
  submitComposerRef.current = submitComposer;

  // Dynamic Auto-Resume on recoverable transient errors (429 / 5xx / network / stream drop).
  useEffect(() => {
    if (!autoResumeEnabled || agent.isShell || activeSub || !visible) {
      cancelPendingAutoResume();
      return;
    }
    if (agent.status === "working" || agent.status === "blocked" || isTurnBusy) {
      cancelPendingAutoResume();
      return;
    }
    const candidate = detectAutoResumeCandidate(displayedEvents, autoResumeHandledErrorIdRef.current);
    if (!candidate) {
      cancelPendingAutoResume();
      if (agent.status === "done" || agent.status === "idle") {
        autoResumeStreakRef.current = 0;
      }
      return;
    }
    if (autoResumePending?.errorId === candidate.errorId) return;
    if (autoResumeStreakRef.current >= AUTO_RESUME_MAX_RETRIES) return;

    const attempt = autoResumeStreakRef.current + 1;
    const delayMs = computeAutoResumeDelayMs(autoResumeStreakRef.current);
    const deadline = Date.now() + delayMs;
    setAutoResumePending({
      errorId: candidate.errorId,
      summary: candidate.summary,
      attempt,
      remainSec: Math.max(1, Math.ceil(delayMs / 1000)),
    });

    if (autoResumeTickRef.current !== null) window.clearInterval(autoResumeTickRef.current);
    autoResumeTickRef.current = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setAutoResumePending((prev) => (prev && prev.errorId === candidate.errorId ? { ...prev, remainSec: left } : prev));
    }, 500);

    if (autoResumeTimerRef.current !== null) window.clearTimeout(autoResumeTimerRef.current);
    autoResumeTimerRef.current = window.setTimeout(() => {
      autoResumeHandledErrorIdRef.current = candidate.errorId;
      autoResumeStreakRef.current = attempt;
      cancelPendingAutoResume();
      submitComposerRef.current(AUTO_RESUME_PROMPT);
    }, delayMs);
  }, [
    activeSub,
    agent.isShell,
    agent.status,
    autoResumeEnabled,
    autoResumePending?.errorId,
    cancelPendingAutoResume,
    displayedEvents,
    isTurnBusy,
    visible,
  ]);

  const steerComposer = () => {
    const initialRaw = readComposerFullText().trim();
    const staged = attachments;
    if (!initialRaw && staged.length === 0) return;
    const slashOutcome = handleClassifiedSlash(initialRaw, "steer", staged, false);
    if (slashOutcome.handled) return;
    const raw = slashOutcome.text;
    const pinnedTarget = getRestoredComposerDraftTarget(agent.key);
    if (pinnedTarget) {
      const targetCheck = verifyDesktopLiveTarget(pinnedTarget, agent, true, { requireOnline: false });
      if (!targetCheck.ok) {
        toast(targetCheck.reason || "原会话已切换或未就绪，已保留草稿未发送", true);
        return;
      }
    }

    const prevOutgoing = chatQueueStore.get().outgoingByAgent[agent.key];
    const prevLastId = prevOutgoing?.[prevOutgoing.length - 1]?.id;
    const steerPromise = steerComposerNow(agent, raw, staged, buildSendOptions());
    if (!didAcceptOutgoingSend(agent.key, prevOutgoing, prevLastId)) {
      toast("上一条消息正在发送中，请稍候再试", true);
      return;
    }
    if (raw) recordComposerHistory(agent.key, raw);
    clearComposerDraftFull(false, false);
    stickRef.current = true;
    setAtBottom(true);
    logAction("chat", "chat.steer", {
      slash: raw.startsWith("/"),
      chars: raw.length,
      files: staged.length,
    });
    setSending(true);
    void steerPromise.finally(() => setSending(false));
    requestAnimationFrame(() => {
      scrollToBottom(false);
      composer.textareaRef.current?.focus({ preventScroll: true });
    });
  };
  steerComposerRef.current = steerComposer;

  const interruptComposer = () => {
    const initialRaw = readComposerFullText().trim();
    const staged = attachments;
    if (!initialRaw && staged.length === 0) return;
    const slashOutcome = handleClassifiedSlash(initialRaw, "interrupt", staged, false);
    if (slashOutcome.handled) return;
    const raw = slashOutcome.text;
    const pinnedTarget = getRestoredComposerDraftTarget(agent.key);
    if (pinnedTarget) {
      const targetCheck = verifyDesktopLiveTarget(pinnedTarget, agent, true, { requireOnline: false });
      if (!targetCheck.ok) {
        toast(targetCheck.reason || "原会话已切换或未就绪，已保留草稿未发送", true);
        return;
      }
    }

    const prevOutgoing = chatQueueStore.get().outgoingByAgent[agent.key];
    const prevLastId = prevOutgoing?.[prevOutgoing.length - 1]?.id;
    const interruptPromise = interruptComposerNow(agent, raw, staged, buildSendOptions());
    if (!didAcceptOutgoingSend(agent.key, prevOutgoing, prevLastId)) {
      toast("上一条消息正在发送中，请稍候再试", true);
      return;
    }
    if (raw) recordComposerHistory(agent.key, raw);
    clearComposerDraftFull(false, false);
    stickRef.current = true;
    setAtBottom(true);
    logAction("chat", "chat.interrupt_send", {
      slash: raw.startsWith("/"),
      chars: raw.length,
      files: staged.length,
    });
    setSending(true);
    void interruptPromise.finally(() => setSending(false));
    requestAnimationFrame(() => {
      scrollToBottom(false);
      composer.textareaRef.current?.focus({ preventScroll: true });
    });
  };

  const interruptTurn = useCallback(() => {
    const live = findAgent(agent.key);
    const online = Boolean(live && liveStore.get().devices[live.deviceId]?.online);
    const targetFence = snapshotDesktopDeliveryTarget(agent, { requireAgent: !agent.isShell && !agentExitedToShell });
    const check = verifyDesktopLiveTarget(targetFence, live, online);
    if (!check.ok) {
      toast(check.reason, true);
      return;
    }
    const fenceParams = buildDesktopRpcFenceParams(targetFence, false);
    const rpcPayload = { agent: agent.key, ...(fenceParams.expectedSessionKey ? { expectedSessionKey: fenceParams.expectedSessionKey } : {}), ...(fenceParams.expectedProgramPid ? { expectedProgramPid: fenceParams.expectedProgramPid } : {}) };
    if (native.available() && localHostIdStore.get() === agent.deviceId && agent.source === "hc" && agent.localId) {
      void native.localTermInterrupt(agent.localId).catch(() =>
        rpcCall(agent.deviceId, "terminal.interrupt", rpcPayload).catch((e) =>
          toast((e as Error).message, true),
        ),
      );
      return;
    }
    void rpcCall(agent.deviceId, "terminal.interrupt", rpcPayload).catch((e) =>
      toast((e as Error).message, true),
    );
  }, [agent, agentExitedToShell, toast]);

  const onAgentActionRef = useRef<(ev: Event) => void>(() => {});
  onAgentActionRef.current = (ev: Event) => {
    const detail = (ev as CustomEvent<{
      agentKey?: string;
      action?: string;
      toggle?: boolean;
      anchorEl?: HTMLElement | null;
      anchorRect?: UsageAnchorRect;
    }>).detail;
    if (!detail || detail.agentKey !== agent.key || !visibleRef.current) return;
    if (embedded && !focused) return;
    switch (detail.action) {
      case "focusComposer":
        if (activeMode !== "chat") selectMode("chat");
        requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
        break;
      case "openModelPicker":
        if (activeMode !== "chat") selectMode("chat");
        setModelMenuOmpTab(normalizeSwitchHarness(agent.harness) === "omp" ? "roles" : "session");
        setModelMenuMode("model");
        break;
      case "openThinkingPicker":
        if (activeMode !== "chat") selectMode("chat");
        setModelMenuMode(effectiveThinkingLevels.length > 0 ? "thinking" : "model");
        break;
      case "openUsageCard":
        if (detail.toggle && usageOpenRef.current) {
          closeUsageView();
        } else {
          openUsageView({
            anchorEl: detail.anchorEl ?? null,
            anchorRect: detail.anchorRect ?? null,
          });
        }
        break;
      case "interruptAgent":
        if (hostOnline && !agent.isShell && canInterruptFocused(agent.status, !embedded || focused, !visibleRef.current)) interruptTurn();
        break;
      case "openPortalLauncher":
        setActivePortalId(null);
        setPortalOrigin("launcher");
        break;
    }
  };

  useEffect(() => {
    if (!visible) return;
    const onAgentAction = (ev: Event) => onAgentActionRef.current(ev);
    window.addEventListener("pocket:agent-action", onAgentAction);
    return () => window.removeEventListener("pocket:agent-action", onAgentAction);
  }, [visible]);

  const submitChoice = async (action: AskDeckActionKind, key: string, writeIn?: string) => {
    if (!questionDeck || !owner || !prompt || promptBusy.current) return;
    const current = () => {
      if (!mountedRef.current || !visibleRef.current || activeModeRef.current !== "chat" ||
          activeAgentKeyRef.current !== agent.key || activeSubKeyRef.current || sessionEpochRef.current !== promptEpoch ||
          eventsOwnerRef.current.agentKey !== agent.key || !liveStore.get().devices[agent.deviceId]?.online) return false;
      const live = findAgent(agent.key);
      const thread = eventsStateRef.current;
      if (!live || (!live.sessionKey && !live.programPid)) return false;
      return inspectAgentPrompt(live, thread.events, thread.sessionKey).prompt?.identity === prompt.identity;
    };
    if (!current()) {
      toast("当前会话或请求已变化，请重新核对", true);
      return;
    }
    promptBusy.current = true;
    try {
      const select = action === "select" || action === "writein";
      if (select && !questionDeck.entries.some(entry => entry.key === key)) return;
      const asyncReply = action === "writein"
        ? resolveAsyncQuestionWriteInReply(questionDeck, writeIn ?? "")
        : resolveAsyncQuestionOptionReply(questionDeck, key);
      let ok: boolean;
      if (asyncReply && questionDeck.callId && openQuestionCall?.isAsync) {
        // A collapsed question is a chat reply, never terminal navigation or a local slash command.
        ok = await sendPromptNow(agent, asyncReply, [], "auto", buildSendOptions());
      } else {
        const keys = select ? buildChoiceSelectKeys({
          entries: questionDeck.entries, targetKey: key, harness: agent.harness,
          multiSelect: action === "select" && questionDeck.multiSelect, confirm: true,
        }) : [key];
        ok = await sendVerifiedMenuAction({
          current,
          read: async () => (await readMenu()).split("\n"),
          key: k => rpcCall(agent.deviceId, "terminal.keys", { agent: agent.key, keys: [k] }),
          input: data => rpcCall(agent.deviceId, "terminal.input", { agent: agent.key, data }),
          wait: ms => new Promise(resolve => window.setTimeout(resolve, ms)),
        }, questionDeck, choiceLines ?? [], keys, writeIn);
      }
      const submitted = ok && shouldMarkAskCallSubmitted(action, questionDeck);
      logAction("ask", "ask." + action, {
        callId: questionDeck.callId ?? null, synced: questionDeck.terminalMenuSynced, submitted,
        qIdx: questionDeck.currentQuestionIndex, totalQ: questionDeck.totalQuestions,
      });
      if (!ok) toast("请求已变化或未能确认，请核对终端", true);
      if (submitted && current()) {
        setSubmittedAskCallId(actionOwner);
        settleAgentPrompt(agent);
      }
    } catch {
      toast("未能确认提交结果，请核对终端", true);
    } finally {
      promptBusy.current = false;
      if (current()) {
        setChoiceScreen(null);
        setChoiceRefreshNonce(n => n + 1);
      }
    }
  };

  const leadingSlashRef = useRef(leadingSlash);
  leadingSlashRef.current = leadingSlash;
  const attBackdropRef = useRef<HTMLDivElement | null>(null);
  const liveAttachmentTokens = useMemo(() => {
    const s = new Set<string>();
    for (const a of attachments) {
      if (a.placeholder) s.add(a.placeholder);
    }
    return s;
  }, [attachments]);
  const liveAttachmentTokensRef = useRef(liveAttachmentTokens);
  liveAttachmentTokensRef.current = liveAttachmentTokens;
  useEffect(() => {
    if (!visible) {
      composerPointerDownRef.current = false;
      composerPointerSelectRef.current = false;
      return;
    }
    const clearPointer = () => {
      composerPointerDownRef.current = false;
      composerPointerSelectRef.current = false;
    };
    window.addEventListener("mouseup", clearPointer);
    window.addEventListener("pointerup", clearPointer);
    return () => {
      window.removeEventListener("mouseup", clearPointer);
      window.removeEventListener("pointerup", clearPointer);
    };
  }, [visible]);
  /** Keeps a collapsed caret out of staged `[图片 #n]` / `[文件 #n]` pills without trapping rightward navigation. */
  const snapComposerCaret = (el: HTMLTextAreaElement, mode: "click" | "nav" = "nav") => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (composerComposingRef.current || liveAttachmentTokensRef.current.size === 0 || start !== end) {
      if (start === end) composerLastCaretRef.current = start;
      return;
    }
    const tokens = findStagedAttachmentTokens(el.value, liveAttachmentTokensRef.current);
    const snapped = snapCollapsedCaretOutsideTokens(tokens, start, end, composerLastCaretRef.current, mode);
    if (snapped !== null && snapped !== start) {
      el.setSelectionRange(snapped, snapped);
      composerLastCaretRef.current = snapped;
      return;
    }
    composerLastCaretRef.current = start;
  };
  const composerAttParts = useMemo(() => {
    if (liveAttachmentTokens.size === 0) return null;
    const parts = splitComposerAttachmentTokens(composerInputValue, liveAttachmentTokens);
    return parts.some((p) => p.kind === "token") ? parts : null;
  }, [composerInputValue, liveAttachmentTokens]);
  const hasAttMirror = Boolean(composerAttParts);
  const [mirrorDrifted, setMirrorDrifted] = useState(false);
  useEffect(() => {
    if (!hasAttMirror && mirrorDrifted) setMirrorDrifted(false);
  }, [hasAttMirror, mirrorDrifted]);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const slashChipSlotRef = useRef<HTMLSpanElement | null>(null);
  const [slashChipLayout, setSlashChipLayout] = useState<SlashChipLayout>({ stacked: false, indentPx: 0 });
  const prevSlashLayoutRef = useRef<SlashChipLayout>(slashChipLayout);
  const leadingSlashKey = leadingSlash ? `${leadingSlash.command.name}:${leadingSlash.command.category ?? ""}` : "";

  useLayoutEffect(() => {
    if (!visible || activeMode !== "chat") return;
    const slot = slashChipSlotRef.current;
    const wrap = composerWrapRef.current;
    if (!leadingSlashKey || !slot || !wrap) {
      setSlashChipLayout((prev) => (prev.indentPx === 0 && !prev.stacked ? prev : { stacked: false, indentPx: 0 }));
      if (slot) slot.style.transform = "";
      return;
    }
    const measure = () => {
      const chipEl = slot.firstElementChild as HTMLElement | null;
      const chipW = chipEl ? chipEl.getBoundingClientRect().width : slot.getBoundingClientRect().width;
      const stageW = wrap.clientWidth;
      const next = computeSlashChipLayout(chipW, stageW);
      setSlashChipLayout((prev) =>
        prev.stacked === next.stacked && prev.indentPx === next.indentPx ? prev : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (isSplitMotionActive()) return;
      measure();
    });
    ro.observe(wrap);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [activeMode, leadingSlashKey, visible]);

  // Re-measure textarea height & attachment mirror whenever `--slash-chip-indent` changes while visible.
  useLayoutEffect(() => {
    if (!visible || activeMode !== "chat") return;
    const ta = composer.textareaRef.current;
    if (!ta) return;
    const slashLayoutChanged =
      prevSlashLayoutRef.current.indentPx !== slashChipLayout.indentPx ||
      prevSlashLayoutRef.current.stacked !== slashChipLayout.stacked;
    prevSlashLayoutRef.current = slashChipLayout;
    resizeComposerTextarea(ta, composerComposing, slashLayoutChanged ? { forceMeasure: true } : undefined);
    if (hasAttMirror && attBackdropRef.current) {
      syncComposerMirrorGeometry(ta, attBackdropRef.current);
    }
    if (slashChipSlotRef.current) {
      slashChipSlotRef.current.style.transform =
        !slashChipLayout.stacked && ta.scrollTop > 0 ? `translateY(${-ta.scrollTop}px)` : "";
    }
  }, [activeMode, composerComposing, composer.textareaRef, hasAttMirror, slashChipLayout, visible]);

  // Stays on through IME compositions: ComposerAttBackdrop mirrors the live (uncommitted) text.
  // Yields immediately if geometry verification ever detects wrapping drift so the caret never detaches.
  const showAttBackdrop = hasAttMirror && !mirrorDrifted;
  useLayoutEffect(() => {
    if (!visible || activeMode !== "chat" || !hasAttMirror) return;
    const bd = attBackdropRef.current;
    const ta = composer.textareaRef.current;
    if (!bd || !ta) return;
    const sync = () => {
      syncComposerMirrorGeometry(ta, bd);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (isSplitMotionActive()) return;
      sync();
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, [activeMode, composer.textareaRef, hasAttMirror, showAttBackdrop, slashChipLayout.indentPx, slashChipLayout.stacked, visible]);

  const applyDeferredAttachmentTokens = useCallback(
    (tokens: string[], insertRange?: ChatPasteInsertRange) => {
      if (!tokens.length) return;
      const el = composer.textareaRef.current;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const isFocused = Boolean(el && active === el);
      const hadFocus = Boolean(insertRange?.hadFocus ?? isFocused);
      const curInput = el ? el.value : composer.readValue();
      const slash = leadingSlashRef.current;
      const { start: selStart, end: selEnd } = resolveDeferredInsertionSelection({
        curInput,
        insertRange,
        isFocused,
        selectionStart: el ? el.selectionStart : null,
        selectionEnd: el ? el.selectionEnd : null,
        lastCaret: composerLastCaretRef.current,
      });
      const { text: nextInput, caret } = insertAttachmentPlaceholders(curInput, selStart, selEnd, tokens);
      const nextFull = slash ? `${slash.rawToken} ${nextInput}` : nextInput;
      const shouldFocus = shouldRestoreComposerFocus(el, active, hadFocus);
      prevComposerInputRef.current = nextInput;
      reconcileComposerAttachments(curInput, nextInput, tokens);
      // Update `composerLastCaretRef` BEFORE `applyValue` so any synchronous `onSelect` /
      // `snapComposerCaret` triggered during DOM value/selection updates never sees a stale caret.
      composerLastCaretRef.current = caret;
      // Write synchronously to the DOM textarea and lock the caret BEFORE React commits so WKWebView
      // can never reset selection to index 0 (left of `[图片 #1]`), without stealing focus if the
      // user moved focus to another input/textarea/modal.
      composer.applyValue(nextInput, caret, shouldFocus);
      setText(nextFull);
      const selEpoch = composerSelectionEpochRef.current;
      requestAnimationFrame(() => {
        const node = composer.textareaRef.current;
        if (!node || node.value !== nextInput) return;
        const clamped = Math.min(caret, node.value.length);
        const stillShouldFocus = shouldRestoreComposerFocus(node, document.activeElement, hadFocus);
        if (stillShouldFocus && document.activeElement !== node) {
          node.focus({ preventScroll: true });
        }
        if (
          shouldRecoverResetCaret({
            isFocused: document.activeElement === node,
            currentValue: node.value,
            expectedValue: nextInput,
            selectionStart: node.selectionStart,
            selectionEnd: node.selectionEnd,
            expectedCaret: clamped,
            selectionEpoch: composerSelectionEpochRef.current,
            expectedSelectionEpoch: selEpoch,
          })
        ) {
          composerLastCaretRef.current = clamped;
          node.setSelectionRange(clamped, clamped);
        }
        composer.syncSize();
      });
    },
    [composer, reconcileComposerAttachments, setText],
  );

  const insertClipboardFallbackText = useCallback(
    (plainText: string, insertRange?: ChatPasteInsertRange) => {
      if (!plainText) return;
      const el = composer.textareaRef.current;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const isFocused = Boolean(el && active === el);
      const hadFocus = Boolean(insertRange?.hadFocus ?? isFocused);
      const curInput = el ? el.value : composer.readValue();
      const slash = leadingSlashRef.current;
      const { start: selStart, end: selEnd } = resolveDeferredInsertionSelection({
        curInput,
        insertRange,
        isFocused,
        selectionStart: el ? el.selectionStart : null,
        selectionEnd: el ? el.selectionEnd : null,
        lastCaret: composerLastCaretRef.current,
      });
      const nextInput = `${curInput.slice(0, selStart)}${plainText}${curInput.slice(selEnd)}`;
      const caret = selStart + plainText.length;
      const nextFull = slash ? `${slash.rawToken} ${nextInput}` : nextInput;
      const shouldFocus = shouldRestoreComposerFocus(el, active, hadFocus);
      prevComposerInputRef.current = nextInput;
      reconcileComposerAttachments(curInput, nextInput);
      composerLastCaretRef.current = caret;
      composer.applyValue(nextInput, caret, shouldFocus);
      setText(nextFull);
    },
    [composer, reconcileComposerAttachments, setText],
  );

  useEffect(() => {
    if (composerComposing || pendingAttTokensRef.current.length === 0) return;
    const queued = pendingAttTokensRef.current.splice(0);
    for (const batch of queued) {
      applyDeferredAttachmentTokens(batch.tokens, batch.insertRange);
    }
  }, [composerComposing, applyDeferredAttachmentTokens]);

  const stageAttachmentsAtCursor = useCallback(
    (
      rawAdded: StagedAttachment[],
      insertRange?: ChatPasteInsertRange,
    ) => {
      if (!rawAdded.length) return;
      const existing = attachmentsRef.current;
      const room = Math.max(0, PUT_LIMITS.files - existing.length);
      if (room <= 0) {
        toast(`一次最多附带 ${PUT_LIMITS.files} 个文件`, true);
        return;
      }
      const seenSigs = new Set(existing.map((a) => a.sig));
      const fresh = rawAdded.filter((a) => !seenSigs.has(a.sig)).slice(0, room);
      if (!fresh.length) return;

      const el = composer.textareaRef.current;
      const curInput = el ? el.value : composer.readValue();
      const slash = leadingSlashRef.current;
      const fullText = slash ? `${slash.rawToken} ${curInput}` : curInput;
      const startIndex = nextAttachmentPlaceholderIndex(
        existing.map((a) => a.placeholder),
        fullText,
      );
      const tagged = fresh.map((item, idx) => ({
        ...item,
        placeholder: item.placeholder || formatAttachmentPlaceholder(item.kind, startIndex + idx),
      }));

      const nextAttachments = [...existing, ...tagged].slice(0, PUT_LIMITS.files);
      attachmentsRef.current = nextAttachments;
      setAttachments(nextAttachments);

      const newTokens = tagged.map((a) => a.placeholder!);
      if (composerComposingRef.current) {
        pendingAttTokensRef.current.push({ tokens: newTokens, insertRange });
        return;
      }
      applyDeferredAttachmentTokens(newTokens, insertRange);
    },
    [applyDeferredAttachmentTokens, composer, setAttachments, toast],
  );

  const handleFiles = useCallback(
    async (
      files: FileList | File[] | null,
      insertRange?: ChatPasteInsertRange,
    ) => {
      const list = files ? Array.from(files) : [];
      if (!list.length) return;
      const startAgentKey = activeAgentKeyRef.current;
      try {
        if (native.available()) {
          const localId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId());
          if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
          if (localId && localId === agent.deviceId) {
            const room = Math.max(0, PUT_LIMITS.files - attachmentsRef.current.length);
            if (room <= 0) {
              toast(`一次最多附带 ${PUT_LIMITS.files} 个文件`, true);
              return;
            }
            const stagedOsItems: Array<{ path: string; name: string; isDir: boolean; size: number }> = [];
            let emptyNotice: string | undefined;
            let nativeSupported = true;
            for (const f of list.slice(0, room)) {
              if (f.size === 0) {
                emptyNotice = `已跳过空文件「${f.name}」`;
                continue;
              }
              const staged = await native.stageLocalAttachment({
                name: f.name || "attachment",
                mime: f.type || undefined,
                bytes: new Uint8Array(await f.arrayBuffer()),
              });
              if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
              if (!staged) {
                nativeSupported = false;
                break;
              }
              stagedOsItems.push(staged);
            }
            if (nativeSupported) {
              if (stagedOsItems.length > 0) {
                const res = stageOsDraggedItems(attachmentsRef.current, stagedOsItems, PUT_LIMITS.files);
                if (res.added.length > 0) stageAttachmentsAtCursor(res.added, insertRange);
                if (res.notice) toast(res.notice, true);
              }
              if (list.length > room) {
                toast(`一次最多附带 ${PUT_LIMITS.files} 个文件`, true);
              } else if (emptyNotice) {
                toast(emptyNotice, true);
              }
              return;
            }
          }
        }
        const res = await prepareDroppedFiles(
          attachmentsRef.current,
          list,
          PUT_LIMITS.files,
          PUT_LIMITS.fileBytes,
          PUT_LIMITS.totalBytes,
        );
        if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) {
          for (const att of res.added) revokeAttachment(att);
          return;
        }
        if (res.added.length) {
          stageAttachmentsAtCursor(res.added, insertRange);
        }
        if (res.notice) toast(res.notice, true);
      } catch (e) {
        if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
        toast((e as Error).message, true);
      }
    },
    [agent.deviceId, stageAttachmentsAtCursor, toast],
  );

  const openAttachmentPicker = useCallback(async () => {
    const startAgentKey = activeAgentKeyRef.current;
    if (native.available()) {
      const localId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId());
      if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
      if (localId && localId === agent.deviceId) {
        const room = Math.max(0, PUT_LIMITS.files - attachmentsRef.current.length);
        if (room <= 0) {
          toast(`一次最多附带 ${PUT_LIMITS.files} 个文件`, true);
          return;
        }
        const ta = composer.textareaRef.current;
        const pickRange: ChatPasteInsertRange | undefined =
          ta && document.activeElement === ta
            ? {
                start: ta.selectionStart ?? ta.value.length,
                end: ta.selectionEnd ?? ta.value.length,
                snapshotValue: ta.value,
                hadFocus: true,
              }
            : undefined;
        const picked = await native.pickFiles(agent.cwd, room);
        if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
        if (picked !== null) {
          if (picked.length > 0) {
            const res = stageOsDraggedItems(attachmentsRef.current, picked, PUT_LIMITS.files);
            if (res.added.length > 0) stageAttachmentsAtCursor(res.added, pickRange);
            if (res.notice && visibleRef.current) toast(res.notice, true);
            if (visibleRef.current) {
              requestAnimationFrame(() => {
                const node = composer.textareaRef.current;
                if (visibleRef.current && shouldRestoreComposerFocus(node, document.activeElement, true)) {
                  node?.focus({ preventScroll: true });
                }
              });
            }
          }
          return;
        }
      }
    }
    if (!mountedRef.current || activeAgentKeyRef.current !== startAgentKey) return;
    fileInputRef.current?.click();
  }, [agent.cwd, agent.deviceId, composer.textareaRef, stageAttachmentsAtCursor, toast]);

  const removeAttachment = useCallback(
    (id: string) => {
      const target = attachmentsRef.current.find((x) => x.id === id);
      if (target) revokeAttachment(target);
      const nextAtts = attachmentsRef.current.filter((x) => x.id !== id);
      attachmentsRef.current = nextAtts;
      setAttachments(nextAtts);

      const el = composer.textareaRef.current;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const inRemoveStrip = Boolean(
        active && el && el.closest(".composer-card")?.querySelector(".hp-drop-wrap")?.contains(active),
      );
      const hadFocus = Boolean(el && (active === el || inRemoveStrip));
      const curInput = el ? el.value : composer.readValue();
      const selStart = el ? (el.selectionStart ?? curInput.length) : curInput.length;
      const selEnd = el ? (el.selectionEnd ?? selStart) : selStart;
      const selDir = (el?.selectionDirection ?? "none") as "forward" | "backward" | "none";

      if (target?.placeholder && curInput.includes(target.placeholder)) {
        const nextInput = removeAttachmentPlaceholder(curInput, target.placeholder);
        const slash = leadingSlashRef.current;
        const nextFull = slash ? `${slash.rawToken} ${nextInput}` : nextInput;
        const nextRange = computeCaretAfterTokenRemoval(
          curInput,
          nextInput,
          target.placeholder,
          selStart,
          selEnd,
        );
        const effectiveActive = inRemoveStrip && typeof document !== "undefined" ? document.body : active;
        const shouldFocus = shouldRestoreComposerFocus(el, effectiveActive, hadFocus);
        prevComposerInputRef.current = nextInput;
        composerLastCaretRef.current = nextRange.end;
        composer.applyValue(nextInput, nextRange.end, shouldFocus);
        if (el && (document.activeElement === el || shouldFocus) && nextRange.start !== nextRange.end) {
          el.setSelectionRange(nextRange.start, nextRange.end, selDir);
        }
        setText(nextFull);
        const selEpoch = composerSelectionEpochRef.current;
        requestAnimationFrame(() => {
          const node = composer.textareaRef.current;
          if (!node || node.value !== nextInput) return;
          const stillShouldFocus = shouldRestoreComposerFocus(node, document.activeElement, hadFocus);
          if (stillShouldFocus && document.activeElement !== node) {
            node.focus({ preventScroll: true });
          }
          if (
            document.activeElement === node &&
            composerSelectionEpochRef.current === selEpoch &&
            (node.selectionStart !== nextRange.start || node.selectionEnd !== nextRange.end)
          ) {
            const clampedStart = Math.min(nextRange.start, node.value.length);
            const clampedEnd = Math.min(nextRange.end, node.value.length);
            composerLastCaretRef.current = clampedEnd;
            node.setSelectionRange(clampedStart, clampedEnd, selDir);
          }
          composer.syncSize();
        });
        return;
      }

      if (target?.placeholder) {
        setText((prevText) => removeAttachmentPlaceholder(prevText, target.placeholder));
      }
      if (hadFocus && el) {
        const selEpoch = composerSelectionEpochRef.current;
        requestAnimationFrame(() => {
          const node = composer.textareaRef.current;
          if (!node || node.value !== curInput) return;
          const stillShouldFocus = shouldRestoreComposerFocus(node, document.activeElement, hadFocus);
          if (stillShouldFocus && document.activeElement !== node) {
            node.focus({ preventScroll: true });
          }
          if (
            document.activeElement === node &&
            composerSelectionEpochRef.current === selEpoch &&
            (node.selectionStart !== selStart || node.selectionEnd !== selEnd)
          ) {
            const len = node.value.length;
            node.setSelectionRange(Math.min(selStart, len), Math.min(selEnd, len), selDir);
          }
          composer.syncSize();
        });
      }
    },
    [composer, setAttachments, setText],
  );

  const prevFocusedRef = useRef(focused);

  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = focused;
    if (embedded && focused && !wasFocused && activeMode === "chat") {
      requestAnimationFrame(() => {
        const ta = composer.textareaRef.current;
        if (ta && canAutoFocusDomTarget(ta, overlayStore.get().open)) {
          ta.focus({ preventScroll: true });
        }
      });
    }
  }, [activeMode, composer.textareaRef, embedded, focused]);

  const prevModeForFocusRef = useRef(activeMode);

  useEffect(() => {
    const prevMode = prevModeForFocusRef.current;
    prevModeForFocusRef.current = activeMode;
    if (prevMode === "term" && activeMode === "chat" && focused && visible && !activeSub) {
      requestAnimationFrame(() => {
        const ta = composer.textareaRef.current;
        if (ta && canAutoFocusDomTarget(ta, overlayStore.get().open)) {
          ta.focus({ preventScroll: true });
        }
      });
    }
  }, [activeMode, activeSub, composer.textareaRef, focused, visible]);

  useLayoutEffect(() => {
    if (visible && activeMode === "chat" && !activeSub) {
      composer.syncSize();
    }
  }, [activeMode, activeSub, composer.syncSize, visible]);

  const pickSlashCommand = useCallback(
    (cmd: SlashCommandItem, allowAutoSend: boolean) => {
      setSlashDismissedFor(null);
      setChipDismissedPrefix(null);
      const hasStaged = attachmentsRef.current.length > 0;
      const action = classifySlashAction(cmd.name, agent.harness, {
        hasAttachments: hasStaged,
        hasThinkingLevels: effectiveThinkingLevels.length > 0,
      });
      if (allowAutoSend && !hasStaged && /^\/resume$/i.test(cmd.name)) {
        recordComposerHistory(agent.key, cmd.name);
        resetPromptHistoryBrowse();
        setText("");
        composer.clearValue();
        const hostName = liveStore.get().devices[agent.deviceId]?.name;
        openRecoveryModal({
          hostId: agent.deviceId,
          hostName,
          cwd: agent.cwd,
          harness: agent.harness,
          agentKey: agent.key,
          localId: agent.source === "hc" ? agent.localId : undefined,
          space: agentSpace(agent) || undefined,
          agentTitle: agentTitle(agent),
          agentStatus: agent.status,
          currentSessionKey: agent.sessionKey,
          source: "slash_resume",
        });
        return;
      }
      if (allowAutoSend && !hasStaged && /^\/rewind$/i.test(cmd.name)) {
        if (isTurnBusy) {
          toast("Agent 正在运行当前轮，请等待完成或先停止后再回退", true);
          return;
        }
        recordComposerHistory(agent.key, cmd.name);
        resetPromptHistoryBrowse();
        setText("");
        composer.clearValue();
        handleRewindToMessage();
        return;
      }
      if (allowAutoSend && !hasStaged && action?.actionKind === "local_ui") {
        recordComposerHistory(agent.key, cmd.name);
        resetPromptHistoryBrowse();
        setText("");
        composer.clearValue();
        if (action.command === "/usage" || action.command === "/usage-limits") {
          openUsageView();
        } else if (action.command === "/model" || action.command === "/models" || action.command === "/switch") {
          const isOmpRoleCmd = normalizeSwitchHarness(agent.harness) === "omp" && action.command !== "/switch";
          setModelMenuOmpTab(isOmpRoleCmd ? "roles" : "session");
          setModelMenuMode("model");
        } else {
          setModelMenuMode("thinking");
        }
        return;
      }
      const extCmd = getInstalledPluginCommands().find((c) => c.name.toLowerCase() === cmd.name.toLowerCase());
      if (extCmd) {
        composer.applyValue(extCmd.template, extCmd.template.length, true);
        setText(extCmd.template);
        return;
      }
      // Never auto-send destructive or PTY slash commands from popup click/Enter:
      // insert the command cleanly into the composer so the user explicitly confirms with Enter.
      if (!cmd.argHint && !/^\/btw$/i.test(cmd.name) && allowAutoSend) {
        composer.applyValue(cmd.name, cmd.name.length, true);
        setText(cmd.name);
        setSlashDismissedFor(cmd.name);
        return;
      }
      const next = `${cmd.name} `;
      composer.applyValue(next, next.length, true);
      setText(next);
    },
    [agent.cwd, agent.deviceId, agent.harness, agent.key, composer, effectiveThinkingLevels.length, handleRewindToMessage, isTurnBusy, openUsageView, resetPromptHistoryBrowse, setText, toast],
  );

  useEffect(() => {
    if (!visible || activeMode !== "chat" || !focused) return;
    const onWindowPaste = (e: ClipboardEvent) => {
      if (activeMode !== "chat" || !focused) return;
      const root = panelRef.current;
      if (!root || root.offsetParent === null) return;
      const target = e.target as HTMLElement | null;
      if (target === composer.textareaRef.current) return;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable || target.closest(".term-box, .xterm, .tp-term"))) {
        return;
      }
      const files = extractClipboardDataFiles(e.clipboardData);
      const ta = composer.textareaRef.current;
      const active = document.activeElement;
      const windowInsertRange: ChatPasteInsertRange | undefined = ta
        ? {
            start: active === ta ? (ta.selectionStart ?? ta.value.length) : ta.value.length,
            end: active === ta ? (ta.selectionEnd ?? ta.value.length) : ta.value.length,
            snapshotValue: ta.value,
            hadFocus: active === ta || active === null || active === document.body || active === document.documentElement,
          }
        : undefined;
      if (files.length) {
        e.preventDefault();
        void handleFiles(files, windowInsertRange);
        return;
      }
      const pasteStartAgentKey = activeAgentKeyRef.current;
      tryHandleNativeClipboardPaste({
        clipboardData: e.clipboardData,
        preventDefault: () => e.preventDefault(),
        agentDeviceId: agent.deviceId,
        existingAttachments: attachmentsRef.current,
        maxFiles: PUT_LIMITS.files,
        insertRange: windowInsertRange,
        resolveLocalHostId: () => Promise.resolve(localHostIdStore.get()).then((id) => id ?? ensureLocalHostDeviceId()),
        stageAttachments: (added, range) => stageAttachmentsAtCursor(added, range),
        handleFiles,
        onNotice: toast,
        isStale: () => !mountedRef.current || activeAgentKeyRef.current !== pasteStartAgentKey || !visibleRef.current,
      });
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [activeMode, agent.deviceId, composer.textareaRef, focused, handleFiles, stageAttachmentsAtCursor, toast, visible]);

  const isSplitOnlyDrag = (e: DragEvent<HTMLDivElement>): boolean =>
    hasTabDrag(e) || hasPanelDrag(e) || hasPaneDrag(e) || (hasWorkspaceDrag(e) && e.altKey);

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (activeMode !== "chat" || isSplitOnlyDrag(e)) return;
    if (!e.dataTransfer?.types?.includes("Files") && !hasWorkspaceDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (activeMode !== "chat" || isSplitOnlyDrag(e)) return;
    if (!e.dataTransfer?.types?.includes("Files") && !hasWorkspaceDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (activeMode !== "chat" || isSplitOnlyDrag(e)) return;
    if (!e.dataTransfer?.types?.includes("Files") && !hasWorkspaceDrag(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (activeMode !== "chat" || isSplitOnlyDrag(e)) return;
    dragDepthRef.current = 0;
    setDragOver(false);
    const ta = composer.textareaRef.current;
    const dropHadFocus = Boolean(
      ta &&
        (document.activeElement === ta ||
          document.activeElement === null ||
          document.activeElement === document.body ||
          document.activeElement === document.documentElement),
    );
    const dropRange: ChatPasteInsertRange | undefined =
      ta && document.activeElement === ta
        ? {
            start: ta.selectionStart ?? ta.value.length,
            end: ta.selectionEnd ?? ta.value.length,
            snapshotValue: ta.value,
            hadFocus: true,
          }
        : ta
          ? {
              start: ta.value.length,
              end: ta.value.length,
              snapshotValue: ta.value,
              hadFocus: dropHadFocus,
            }
          : undefined;
    const snap = snapshotDroppedDataTransfer(e.dataTransfer);
    const wsItem = readWorkspaceDrag(e);
    if (wsItem) {
      e.preventDefault();
      e.stopPropagation();
      endWorkspaceDrag();
      if (wsItem.hostId !== agent.deviceId) {
        toast(CROSS_HOST_WORKSPACE_DROP_ERROR, true);
        return;
      }
      const stagedItem = stageWorkspaceDragItem(wsItem, agent.deviceId);
      stageAttachmentsAtCursor([stagedItem], dropRange);
      return;
    }
    const hasDropPayload =
      snap.entries.length > 0 ||
      snap.files.length > 0 ||
      Boolean(e.dataTransfer?.types?.includes("Files"));
    if (!hasDropPayload) return;
    e.preventDefault();
    e.stopPropagation();

    const dropStartAgentKey = activeAgentKeyRef.current;
    void (async () => {
      if (native.available()) {
        const localId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId());
        if (!mountedRef.current || activeAgentKeyRef.current !== dropStartAgentKey) return;
        if (localId && localId === agent.deviceId) {
          const osItems = filterTrustedOsDraggedItems(snap, await readOsDraggedPaths());
          if (!mountedRef.current || activeAgentKeyRef.current !== dropStartAgentKey) return;
          if (osItems.length > 0) {
            const res = stageOsDraggedItems(attachmentsRef.current, osItems, PUT_LIMITS.files);
            if (res.added.length > 0) {
              stageAttachmentsAtCursor(res.added, dropRange);
            }
            if (res.notice && visibleRef.current) toast(res.notice, true);
            if (visibleRef.current) {
              requestAnimationFrame(() => {
                const node = composer.textareaRef.current;
                if (visibleRef.current && shouldRestoreComposerFocus(node, document.activeElement, dropHadFocus)) {
                  node?.focus({ preventScroll: true });
                }
              });
            }
            return;
          }
        }
      }

      const collected = await collectDroppedFilesSafe(snap, { maxFiles: PUT_LIMITS.files });
      if (!mountedRef.current || activeAgentKeyRef.current !== dropStartAgentKey) return;
      if (collected.files.length > 0) {
        await handleFiles(collected.files, dropRange);
      } else if (collected.skippedDirs.length > 0) {
        toast("当前连接不支持直接读取空文件夹或受限目录，请拖入具体文件", true);
      }
      requestAnimationFrame(() => {
        const node = composer.textareaRef.current;
        if (shouldRestoreComposerFocus(node, document.activeElement, dropHadFocus)) {
          node?.focus({ preventScroll: true });
        }
      });
    })();
  };

  const agentRef = useRef(agent);
  agentRef.current = agent;
  const subTrailRef = useRef(subTrail);
  subTrailRef.current = subTrail;
  const selectModeRef = useRef(selectMode);
  selectModeRef.current = selectMode;
  // Explicit interrupt and panel dismissal only. Neither is an answer to a prompt.
  const sendKeys = async (keys: ["ctrl+c"] | ["esc"]) => {
    const current = findAgent(agent.key);
    if (!mountedRef.current || !visibleRef.current || activeModeRef.current !== "chat" || activeSubKeyRef.current ||
        (embedded && !focused) || sessionEnded || sessionEpochRef.current !== promptEpoch ||
        !current || (!current.sessionKey && !current.programPid) || current.isShell || current.dormant || current.exitedToShell ||
        !liveStore.get().devices[agent.deviceId]?.online || promptIdentity(current) !== promptIdentity(agent)) return;
    if (keys[0] === "esc" && (!agent.subscreen || agent.subscreen !== current.subscreen || current.interaction)) return;
    try {
      await rpcCall(current.deviceId, "terminal.keys", { agent: current.key, keys });
    } catch {
      toast("未能确认操作结果，请核对终端", true);
    }
  };
  const sendKeysRef = useRef(sendKeys);
  sendKeysRef.current = sendKeys;
  const chatPaneRef = useRef<HTMLDivElement | null>(null);
  const chatCtrlCStateRef = useRef({
    activeMode,
    focused: !embedded || focused,
    hostOnline,
    isShell: Boolean(agent.isShell),
    exitedToShell,
    sessionEnded,
    viewingSubagent: Boolean(activeSub),
    localModalOpen: Boolean(portalOrigin !== null || rewindOpen),
    agentKey: agent.key,
    agentStatus: agent.status,
  });
  chatCtrlCStateRef.current = {
    activeMode,
    focused: !embedded || focused,
    hostOnline,
    isShell: Boolean(agent.isShell),
    exitedToShell,
    sessionEnded,
    viewingSubagent: Boolean(activeSub),
    localModalOpen: Boolean(portalOrigin !== null || rewindOpen),
    agentKey: agent.key,
    agentStatus: agent.status,
  };

  useEffect(() => {
    if (!visible || activeMode !== "chat") return;
    const onChatCtrlC = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const st = chatCtrlCStateRef.current;
      const shellState = shellStore.get();
      const shellOverlayOpen = Boolean(
        shellState.settings ||
          shellState.palette ||
          shellState.browserHubOpen ||
          shellState.recoveryOpen ||
          shellState.workbenchMode === "assistant" ||
          overlayStore.get().open > 0,
      );
      const domCtx = resolveChatCtrlCDomContext({
        target: e.target,
        chatPaneEl: chatPaneRef.current,
        composerEl: composer.textareaRef.current,
        doc: document,
        shellOverlayOpen,
        localModalOpen: st.localModalOpen,
      });
      const imeGuarded = domCtx.targetIsComposer ? composer.isImeGuarded(e) : false;
      if (
        !shouldForwardChatCtrlC({
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          repeat: e.repeat,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          defaultPrevented: e.defaultPrevented,
          activeMode: st.activeMode,
          visible: visibleRef.current,
          focused: st.focused,
          hostOnline: st.hostOnline,
          isShell: st.isShell,
          exitedToShell: st.exitedToShell,
          sessionEnded: st.sessionEnded,
          viewingSubagent: st.viewingSubagent,
          imeGuarded,
          ...domCtx,
        })
      ) {
        return;
      }
      e.preventDefault();
      logAction("ui", "ui.chat.ctrl_c", { agent: st.agentKey, status: st.agentStatus });
      void sendKeysRef.current(["ctrl+c"]);
    };
    window.addEventListener("keydown", onChatCtrlC);
    return () => window.removeEventListener("keydown", onChatCtrlC);
  }, [visible, activeMode, composer]);

  const interruptTurnRef = useRef(interruptTurn);
  interruptTurnRef.current = interruptTurn;
  const chatEscapeStateRef = useRef({
    activeMode,
    focused: !embedded || focused,
    hostOnline,
    isShell: Boolean(agent.isShell),
    exitedToShell,
    sessionEnded,
    viewingSubagent: Boolean(activeSub),
    agentKey: agent.key,
    agentStatus: agent.status,
    slashOpen,
    usageOpen,
    modelMenuOpen: modelMenuMode !== null,
    findOpen,
    portalOpen: portalOrigin !== null,
    rewindOpen,
    killConfirmOpen,
  });
  chatEscapeStateRef.current = {
    activeMode,
    focused: !embedded || focused,
    hostOnline,
    isShell: Boolean(agent.isShell),
    exitedToShell,
    sessionEnded,
    viewingSubagent: Boolean(activeSub),
    agentKey: agent.key,
    agentStatus: agent.status,
    slashOpen,
    usageOpen,
    modelMenuOpen: modelMenuMode !== null,
    findOpen,
    portalOpen: portalOrigin !== null,
    rewindOpen,
    killConfirmOpen,
  };

  useEffect(() => {
    if (!visible || activeMode !== "chat") return;
    const onChatEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const st = chatEscapeStateRef.current;
      const shellState = shellStore.get();
      const shellOverlayOpen = Boolean(
        shellState.settings ||
          shellState.palette ||
          shellState.browserHubOpen ||
          shellState.recoveryOpen ||
          shellState.peek ||
          shellState.workbenchMode === "assistant",
      );
      const overlayOpenCount = overlayStore.get().open;
      const domCtx = resolveChatCtrlCDomContext({
        target: e.target,
        chatPaneEl: chatPaneRef.current,
        composerEl: composer.textareaRef.current,
        doc: document,
        shellOverlayOpen: shellOverlayOpen || overlayOpenCount > 0,
        localModalOpen: st.portalOpen || st.rewindOpen || st.killConfirmOpen,
      });
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      const escapeLocal = Boolean(targetEl?.closest?.('[data-escape-local="true"]'));
      const imeGuarded = composer.isImeGuarded(e);
      if (
        !shouldInterruptChatOnEscape({
          key: e.key,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          repeat: e.repeat,
          defaultPrevented: e.defaultPrevented,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          imeGuarded,
          visible: visibleRef.current,
          activeMode: st.activeMode,
          focused: st.focused,
          hostOnline: st.hostOnline,
          isShell: st.isShell,
          exitedToShell: st.exitedToShell,
          sessionEnded: st.sessionEnded,
          viewingSubagent: st.viewingSubagent,
          agentStatus: st.agentStatus,
          slashOpen: st.slashOpen,
          usageOpen: st.usageOpen,
          modelMenuOpen: st.modelMenuOpen,
          findOpen: st.findOpen,
          portalOpen: st.portalOpen,
          rewindOpen: st.rewindOpen,
          killConfirmOpen: st.killConfirmOpen,
          shellOverlayOpen,
          overlayOpenCount,
          hasBlockingDomOverlay: domCtx.hasBlockingOverlay || escapeLocal,
          targetIsOtherEditable: domCtx.targetIsOtherEditable,
          targetInPaneOrBody:
            domCtx.targetIsComposer || domCtx.targetInsideChatPane || domCtx.targetIsDocumentBody,
        })
      ) {
        return;
      }
      e.preventDefault();
      logAction("ui", "ui.chat.escape_interrupt", { agent: st.agentKey });
      interruptTurnRef.current();
    };
    window.addEventListener("keydown", onChatEscape);
    return () => window.removeEventListener("keydown", onChatEscape);
  }, [visible, activeMode, composer]);

  const handleTimelineOpenSub = useCallback(
    (s: SubSession) => selectSubInPlace(s, subTrailRef.current),
    [selectSubInPlace],
  );
  const handleTimelineOpenSubAside = useCallback(
    (s: SubSession) => openSubAsideView(s, subTrailRef.current),
    [openSubAsideView],
  );
  const handleTimelineOpenFile = useCallback((target: string) => {
    openAgentFileTarget(agentRef.current, target);
  }, []);
  const handleTimelineSwitchToTerminal = useCallback(() => {
    selectModeRef.current("term");
  }, []);
  const handleTimelineDismissCommandPanel = useCallback(() => {
    void sendKeysRef.current(["esc"]);
  }, []);

  const hasSending = sending || reconciled.unmatched.some((s) => s.state === "sending");
  const liveBusyAgent = isLiveBusyAgent({ exitedToShell, isShell: Boolean(agent.isShell), agentStatus: agent.status });
  const emptyNotice = resolveChatEmptyNoticeState({
    hasAnyRenderedRows, isPlainShellChat, activeSub: Boolean(activeSub), sessionEnded, exitedToShell,
    isShell: Boolean(agent.isShell), sessionKey: agent.sessionKey ?? (exitedToShell ? null : eventsState.sessionKey),
    hostSources, hasHistory: !sessionClearedNotice && Boolean((agent.turn ?? 0) > 0 || agent.preview?.trim()),
    bindFailed, isInitialLoading: activeSub ? subInitialLoading : (chatInitialLoading || loadingOlder),
    isBindingSession: chatBindingSession, agentStatus: agent.status, awaitingReply: reconciled.awaitingReply,
    hasSending, eventsError: activeSub ? subEventsError : sessionEventsError,
  });
  const emptyNoticeKind = emptyNotice.kind;
  const showEmptyState = emptyNoticeKind !== "none";
  const handleRetrySessionEvents = useCallback(() => {
    if (retryingEvents) return;
    clearColdRetryTimer();
    const targetAgentKey = agent.key;
    const targetSubKey = activeSub?.key;
    if (targetSubKey) {
      const token = eventsRetryGuardRef.current.begin(targetAgentKey, targetSubKey);
      setRetryingEvents(true);
      void rpcCall(agent.deviceId, "session.events", { agent: targetAgentKey, sub: targetSubKey, limit: INITIAL_EVENTS_FETCH_LIMIT })
        .then((res) => { if (!mountedRef.current || !eventsRetryGuardRef.current.isCurrent(token, activeAgentKeyRef.current, activeSubKeyRef.current)) return; setSubEventsError(extractResponseCooldownFailure(res)); setSubEvents((prev) => mergeConvEvents(prev, res.events)); })
        .catch((err) => { if (mountedRef.current && eventsRetryGuardRef.current.isCurrent(token, activeAgentKeyRef.current, activeSubKeyRef.current)) setSubEventsError(parseSessionEventsError(err)); })
        .finally(() => { if (mountedRef.current && eventsRetryGuardRef.current.isCurrentSeq(token.seq)) setRetryingEvents(false); });
      return;
    }
    if (!agent.sessionKey) { setBindFailed(false); setSessionEventsError(null); setBindAttemptNonce((n) => n + 1); return; }
    const token = eventsRetryGuardRef.current.begin(targetAgentKey, undefined);
    const retryEpoch = sessionEpochRef.current; const targetSessionKey = agent.sessionKey; goneSessionRef.current = null;
    setRetryingEvents(true);
    void rpcCall(agent.deviceId, "session.events", { agent: targetAgentKey, limit: INITIAL_EVENTS_FETCH_LIMIT })
      .then((res) => { if (mountedRef.current && eventsRetryGuardRef.current.isCurrent(token, activeAgentKeyRef.current, activeSubKeyRef.current)) applySessionEventsResponse("initial", targetAgentKey, targetSessionKey, res, { forceReplace: eventsLenRef.current === 0, reqEpoch: retryEpoch }); })
      .catch((err) => { if (mountedRef.current && eventsRetryGuardRef.current.isCurrent(token, activeAgentKeyRef.current, activeSubKeyRef.current)) handleSessionEventsFailure(err, targetAgentKey, targetSessionKey, retryEpoch); })
      .finally(() => { if (mountedRef.current && eventsRetryGuardRef.current.isCurrentSeq(token.seq)) setRetryingEvents(false); });
  }, [activeSub, agent.deviceId, agent.key, agent.sessionKey, applySessionEventsResponse, clearColdRetryTimer, handleSessionEventsFailure, retryingEvents]);
  const handleRetrySessionBind = useCallback(() => {
    const nextAttempt = bindAttemptNonce + 1;
    trackSessionBindRetry({ harness: agent.harness, status: agent.status, source: agent.source, attempt: nextAttempt });
    setSessionEventsError(null); setBindAttemptNonce(nextAttempt);
  }, [agent.harness, agent.source, agent.status, bindAttemptNonce]);
  useEffect(() => {
    if (!visible || activeMode !== "chat" || emptyNoticeKind !== "session_unbound") return;
    trackSessionUnbound({
      harness: agent.harness,
      status: agent.status,
      source: agent.source,
      bindAttempt: bindAttemptNonce,
    });
  }, [activeMode, agent.harness, agent.source, agent.status, bindAttemptNonce, emptyNoticeKind, visible]);
  const terminalQueueBadgeCount =
    rawTerminalQueued.length > 0
      ? terminalQueuedItems.length
      : Math.max(0, (agent.queued ?? 0) - injectedTerminalTexts.size);
  const totalQueuedCount = queued.length + terminalQueueBadgeCount;

  const clearActiveChatFindHighlight = useCallback(() => {
    const prev = activeFindHighlightRef.current;
    if (!prev) return;
    activeFindHighlightRef.current = null;
    prev.dispose();
    const { el, outline, outlineOffset, borderRadius, boxShadow, prevAttr } = prev;
    el.style.outline = outline;
    el.style.outlineOffset = outlineOffset;
    el.style.borderRadius = borderRadius;
    el.style.boxShadow = boxShadow;
    if (prevAttr === null) el.removeAttribute(CHAT_FIND_MATCH_ATTR);
    else el.setAttribute(CHAT_FIND_MATCH_ATTR, prevAttr);
  }, []);

  // Pin even the first manual match before a late prepend can change its index.
  useLayoutEffect(() => {
    if (!findTarget && activeChatMatch) setFindTarget(pinChatMatch(activeChatMatch, findOwner));
  }, [activeChatMatch, findOwner, findTarget]);

  const findPager = useMemo(() => createAgentSearchPager(100), [findTarget]);
  useEffect(() => {
    if (!chatSearchResult?.needsOlder || !visible || !findOpen || activeMode !== "chat") {
      setFindPageStatus(undefined);
      return;
    }
    if (loadingOlder || chatInitialLoading || chatBindingSession || inFlightCursorRef.current !== null) return;
    const blocked = activeSub || isPlainShellChat ? "当前视图无法定位原消息"
      : loadOlderError || sessionEventsError ? "读取历史失败，请重试"
      : findPager(olderCursor);
    setFindPageStatus(blocked);
    if (!blocked) void loadOlderEvents();
  }, [activeMode, activeSub, chatBindingSession, chatInitialLoading, chatSearchResult?.needsOlder,
    findOpen, findPager, isPlainShellChat, loadOlderError, loadOlderEvents, loadingOlder, olderCursor, sessionEventsError, visible]);

  const stepChatFind = useCallback(
    (delta: 1 | -1) => {
      if (!chatSearchResult || chatSearchResult.index < 0) return;
      const { matches, index } = chatSearchResult;
      const next = matches[(index + delta + matches.length) % matches.length];
      if (next) setFindTarget(pinChatMatch(next, findOwner));
    },
    [chatSearchResult, findOwner],
  );
  const stepChatFindRef = useRef(stepChatFind);
  stepChatFindRef.current = stepChatFind;

  const closeChatFind = useCallback(() => {
    clearActiveChatFindHighlight();
    setFindTarget(undefined);
    setFindOpen(false);
  }, [clearActiveChatFindHighlight]);
  const closeChatFindRef = useRef(closeChatFind);
  closeChatFindRef.current = closeChatFind;

  // Close Chat FindBar cleanly if user switches this pane from Chat to Terminal mode.
  useEffect(() => {
    if (activeMode !== "chat" && findOpen) {
      clearActiveChatFindHighlight();
      setFindTarget(undefined);
      setFindOpen(false);
    }
  }, [activeMode, clearActiveChatFindHighlight, findOpen]);

  // Consume any pending Cmd+O -> Chat jump on mount, agent switch, or tab activation.
  const prevFindAgentKeyRef = useRef(agent.key);
  useEffect(() => {
    const agentChanged = prevFindAgentKeyRef.current !== agent.key;
    prevFindAgentKeyRef.current = agent.key;
    if (agentChanged) {
      clearActiveChatFindHighlight();
      setFindOpen(false);
      setFindTarget(undefined);
    }
    if (!visible || activeMode !== "chat") return;
    const pendingJump = consumePendingChatJump(agent.key);
    if (pendingJump) {
      setFindQuery(pendingJump.query);
      setSubTrail([]);
      setFindOpts(DEFAULT_PANE_FIND_OPTIONS);
      setFindTarget(pendingJump);
      setFindOpen(true);
      setFindFocusSeq((n) => n + 1);
    }
  }, [activeMode, agent.key, clearActiveChatFindHighlight, visible]);

  // Listen to unified PANE_FIND_EVENT when Chat UI is visible and active.
  useEffect(() => {
    if (!visible || activeMode !== "chat") return;
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail) return;
      if (!visibleRef.current || activeModeRef.current !== "chat") return;
      const rootEl = panelRef.current;
      if (!rootEl) return;
      if (detail.targetPaneId) {
        const paneEl = rootEl.closest<HTMLElement>(".v3-pane");
        const ownPaneId = paneEl?.getAttribute("data-pane-id");
        if (ownPaneId && ownPaneId !== detail.targetPaneId) return;
      }
      const matchesTarget = detail.targetAgentKey
        ? detail.targetAgentKey === activeAgentKeyRef.current &&
          (Boolean(detail.targetPaneId) || focusedRef.current || isPaneElementActive(rootEl))
        : isPaneElementActive(rootEl);
      if (!matchesTarget) return;
      if (detail.action === "open") {
        // Consume any matching pending Cmd+O jump so the effect won't re-apply it.
        const pendingJump = detail.targetAgentKey ? consumePendingChatJump(activeAgentKeyRef.current) : null;
        if (detail.targetEventId && !pendingJump) return; // Already consumed by the activation effect.
        const seededQuery = pendingJump?.query ?? detail.seedQuery;
        const seededEventId = pendingJump?.eventId ?? detail.targetEventId;
        if (seededQuery) setFindQuery(seededQuery);
        if (seededEventId) {
          setSubTrail([]);
          setFindOpts(DEFAULT_PANE_FIND_OPTIONS);
          setFindTarget(pendingJump ?? undefined);
        } else if (seededQuery !== undefined) {
          setFindTarget(undefined);
        }
        setFindOpen(true);
        setFindFocusSeq((n) => n + 1);
      } else if (detail.action === "next") {
        if (findOpenRef.current) stepChatFindRef.current(1);
      } else if (detail.action === "prev") {
        if (findOpenRef.current) stepChatFindRef.current(-1);
      } else if (detail.action === "close") {
        if (findOpenRef.current) closeChatFindRef.current();
      }
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    return () => window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
  }, [activeMode, visible]);

  // Position a newly mounted match before paint. A live tail must not steal the reader back.
  useLayoutEffect(() => {
    if (!findOpen || !visible || activeMode !== "chat" || !activeChatMatch) {
      clearActiveChatFindHighlight();
      return;
    }
    const columnEl = chatColumnRef.current;
    if (!columnEl) return;

    const eventKey = escapeCssAttrValue(activeChatMatch.eventId);
    let targetEl: HTMLElement | null = columnEl.querySelector<HTMLElement>(
      `[data-event-id="${eventKey}"], [data-turn-row-id="${eventKey}"], [data-result-event-id="${eventKey}"]`,
    );

    if (!targetEl && !isPlainShellChat && !showEmptyState && !(chatDomHibernated && !visible && stickRef.current)) {
      // Find results index all loaded events; the painted column holds a
      // contiguous slice. Count only rendered siblings of the first live row.
      const first = columnEl.querySelector<HTMLElement>("[data-chat-spacer=before]");
      const offset = first ? Array.prototype.indexOf.call(columnEl.children, first) + 1
        : Number(!activeSub && (loadingOlder || (loadOlderError && Boolean(olderCursor)) ||
          (!olderCursor && hasLoadedOlder && foldedRows.length > 0))) +
          Number(!activeSub && Boolean(sessionClearedNotice) && !sessionEnded) +
          Number(!activeSub && isDormantAgent && wakingDormant) +
          Number(!activeSub && ((sessionEnded && !liveBusyAgent) || (exitedToShell && !agent.sessionKey)));
      if (page.match >= 0) {
        const candidate = columnEl.children[offset + page.match];
        if (candidate instanceof HTMLElement) {
          const id = candidate.dataset.eventId ?? candidate.dataset.turnRowId;
          if (!id || id === activeChatMatch.eventId || candidate.classList.contains("t3-work-block")) targetEl = candidate;
        }
      }
    }

    const identity = JSON.stringify([findOwner.key, findOwner.sessionKey, activeChatMatch.eventId, activeChatMatch.field,
      activeChatMatch.start, activeChatMatch.end, findFocusSeq]);
    if (targetEl && activeFindHighlightRef.current?.el === targetEl && activeFindHighlightRef.current.identity === identity) return;
    clearActiveChatFindHighlight();
    const scroll = chatScrollRef.current;
    if (!targetEl || !scroll) {
      setFindRangeStatus("原消息在当前视图不可见");
      return;
    }
    setFindRangeStatus(undefined);
    stickRef.current = false;
    readingAnchorRef.current = null;
    historyInputRef.current = false;
    setAtBottom(false);
    smoothScrollUntilRef.current = 0;

    const dispose = revealChatRange(targetEl, activeChatMatch, chatSearchResult?.source ?? "", scroll, (delta) => {
      markProgrammaticScroll();
      scroll.scrollTop += delta;
      prevScrollTopRef.current = scroll.scrollTop;
      syncReadingPosition(scroll, true);
    }, setFindRangeStatus);
    activeFindHighlightRef.current = {
      el: targetEl, identity, dispose,
      outline: targetEl.style.outline,
      outlineOffset: targetEl.style.outlineOffset,
      borderRadius: targetEl.style.borderRadius,
      boxShadow: targetEl.style.boxShadow,
      prevAttr: targetEl.getAttribute(CHAT_FIND_MATCH_ATTR),
    };
    targetEl.setAttribute(CHAT_FIND_MATCH_ATTR, "true");
    targetEl.style.outline = CHAT_FIND_HIGHLIGHT_OUTLINE;
    targetEl.style.outlineOffset = CHAT_FIND_HIGHLIGHT_OFFSET;
    targetEl.style.borderRadius = CHAT_FIND_HIGHLIGHT_RADIUS;
    targetEl.style.boxShadow = CHAT_FIND_HIGHLIGHT_SHADOW;
  }, [
    activeChatMatch, chatSearchResult?.source, findFocusSeq, findOwner, page, isDormantAgent, wakingDormant, syncReadingPosition, markProgrammaticScroll,
    activeMode,
    activeSub,
    agent.sessionKey,
    chatDomHibernated,
    clearActiveChatFindHighlight,
    exitedToShell,
    findOpen,
    findOpts,
    findQuery,
    foldedRows.length,
    hasLoadedOlder,
    isPlainShellChat,
    liveBusyAgent,
    loadOlderError,
    loadingOlder,
    olderCursor,
    sessionClearedNotice,
    sessionEnded,
    showEmptyState,
    timelineSegments,
    visible,
  ]);

  useEffect(() => () => clearActiveChatFindHighlight(), [clearActiveChatFindHighlight]);

  const hasRtPin = !activeSub && !isPlainShellChat && pinBarState.visible;
  const hasRtPinExpanded = hasRtPin && pinBarState.expanded;
  const hasAskDeck = !activeSub && Boolean(questionDeck);
  const hasQueueShelf = !activeSub && totalQueuedCount > 0;
  const hasOverlayPop =
    !activeSub &&
    (hasRtPinExpanded || ((usageOpen || slashOpen) && visible && activeMode === "chat"));
  const hasPaneFind = findOpen;

  return (
    <div
      ref={panelRef}
      style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0, position: "relative" }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Top Bar (standalone narrow/mobile view only; v3 panes use PaneHead top-right switch) */}
      {!embedded ? (
        <div className="between wrap" style={{ padding: "10px 14px", borderBottom: "1px solid var(--divider)", flexShrink: 0, flexWrap: "wrap", rowGap: 8 }}>
          <div className="row" style={{ minWidth: 0, flex: "1 1 200px" }}>
            {mobile && onBack ? (
              <PocketIconButton size="sm" onClick={onBack} tooltip="返回">
                <ArrowLeft size={16} />
              </PocketIconButton>
            ) : null}
            <VendorAvatar harness={agent.harness} isShell={agent.isShell} size={36} />
            <div className="grow">
              <div style={{ fontWeight: 800, fontSize: fs(15) }} className="truncate">{spacedTitle(agent)}</div>
              <div className="faint truncate">{agent.cwd || agent.where || agent.harness}</div>
            </div>
          </div>

          <div className="row" style={{ gap: 8 }}>
            {activeSub ? (
              <SubagentHeaderLineage
                mainTitle={spacedTitle(agent)}
                trail={subTrail}
                rootSubs={subs}
                activeSubs={activeChildSubs}
                deviceId={agent.deviceId}
                agentKey={agent.key}
                onGoRoot={goRootSub}
                onSelectCrumbIndex={selectCrumbIndex}
                onSelectSub={selectSubInPlace}
                onOpenAside={openSubAsideView}
              />
            ) : knownSubCount > 0 ? (
              <SubagentCatalogTrigger
                deviceId={agent.deviceId}
                agentKey={agent.key}
                harness={agent.harness}
                knownCount={knownSubCount}
                subs={subs}
                onSelectSub={selectSubInPlace}
                onOpenAside={openSubAsideView}
                onRefresh={refreshRootSubs}
              />
            ) : null}
            {!agent.isShell && inlineQuota && (activeMode === "term" || mobile) ? (
              <button
                type="button"
                className={`v3-pane-quota-chip mono tone-${inlineQuota.tone}${usageOpen ? " open" : ""}`}
                data-testid="standalone-header-quota-chip"
                aria-expanded={usageOpen}
                aria-label={`OAuth 额度 ${inlineQuota.compactText}`}
                title={`${inlineQuota.tooltip}\n点击查看用量与额度详情（${shortcutText("openUsageCard")}）`}
                onClick={(e) => {
                  if (usageOpen) {
                    closeUsageView();
                    return;
                  }
                  const targetEl = e.currentTarget;
                  const r = targetEl.getBoundingClientRect();
                  openUsageView({
                    anchorEl: targetEl,
                    anchorRect: {
                      left: r.left,
                      top: r.top,
                      right: r.right,
                      bottom: r.bottom,
                      width: r.width,
                      height: r.height,
                    },
                  });
                }}
              >
                <Gauge size={11} className="v3-pane-quota-ic" aria-hidden="true" />
                <span className="v3-pane-quota-text">{mobile ? inlineQuota.shortText : inlineQuota.compactText}</span>
              </button>
            ) : null}
            {canUseChatUi(agent) ? (
              <div className="segmented has-hint" title={`切换对话 / 终端视图（${shortcutText("togglePaneMode")}）`}>
                <button
                  className={activeMode === "chat" ? "active" : ""}
                  onMouseEnter={() => {
                    if (activeMode !== "chat" && !agent.isShell && !exitedToShell && agent.sessionKey && hostHasUniflo) {
                      void termToChatPrefetcher.prefetch(agent.deviceId, agent.key, agent.sessionKey);
                    }
                  }}
                  onClick={() => selectMode("chat")}
                >
                  对话
                </button>
                <button
                  className={activeMode === "term" ? "active" : ""}
                  title={
                    agent.subscreen
                      ? "终端正打开子面板（发消息将自动返回）"
                      : awaitingInput
                        ? "终端正等待确认或输入"
                        : undefined
                  }
                  onClick={() => selectMode("term")}
                >
                  终端
                  {Boolean(agent.subscreen) || awaitingInput ? (
                    <span className="term-attn-dot" aria-hidden />
                  ) : null}
                </button>
                <SpatialHint shortcut="togglePaneMode" corner="bottom" />
              </div>
            ) : null}
            {onOpenWorkbench && agent.cwd && !agent.isShell ? (
              <PocketIconButton size="sm" tooltip="在工作台看它的文件" onClick={() => onOpenWorkbench(agent.key)}>
                <FolderOpen size={14} />
              </PocketIconButton>
            ) : null}
            <PocketIconButton
              size="sm"
              tooltip="跨端窗口、浏览器与文件回传"
              onClick={() => {
                setActivePortalId(null);
                setPortalOrigin("launcher");
              }}
            >
              <ScreenShare size={14} />
            </PocketIconButton>
            <span className="has-hint" style={{ position: "relative", display: "inline-flex" }}>
              <PocketIconButton
                size="sm"
                tooltip={`中断当前轮（${shortcutText("interruptAgent")}）`}
                onClick={interruptTurn}
              >
                <Square size={14} />
              </PocketIconButton>
              <SpatialHint shortcut="interruptAgent" corner="bottom" />
            </span>
            <PocketIconButton
              size="sm"
              tooltip="关闭终端"
              onClick={() => setKillConfirmOpen(true)}
            >
              <Trash2 size={14} />
            </PocketIconButton>
          </div>
        </div>
      ) : null}

      {termVisited ? (
        <div
          className="term-pane-layer"
          aria-hidden={activeMode !== "term"}
          inert={activeMode !== "term" || !visible ? true : undefined}
          style={
            activeMode === "term"
              ? { flex: 1, minHeight: 0, display: "flex" }
              : {
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  visibility: "hidden",
                  pointerEvents: "none",
                  userSelect: "none",
                  WebkitUserSelect: "none",
                  zIndex: -1,
                }
          }
        >
          <PocketErrorBoundary resetKey={agent.key} title="终端视图加载出错">
            <MemoTerminalSurface agent={agent} active={visible && activeMode === "term"} focused={focused && visible} />
          </PocketErrorBoundary>
        </div>
      ) : null}

      {chatVisited ? (
      <div
        ref={chatPaneRef}
        className={`chat-pane-layer${activeMode === "chat" ? " is-active" : " is-hidden"}${hasRtPin ? " has-rt-pin" : ""}${hasAskDeck ? " has-ask-deck" : ""}${hasQueueShelf ? " has-queue" : ""}${hasOverlayPop ? " has-overlay-pop" : ""}${hasPaneFind ? " has-pane-find" : ""}`}
        aria-hidden={activeMode !== "chat"}
        inert={activeMode !== "chat" || !visible ? true : undefined}
      >
      {findOpen ? (
        <div
          style={{
            flex: "none",
            display: "flex",
            justifyContent: "flex-end",
            padding: "6px 12px",
            borderBottom: "1px solid var(--divider)",
            background: "var(--surface-2)",
          }}
        >
          <PaneFindBar
            open={findOpen}
            query={findQuery}
            onQueryChange={(q) => {
              setFindTarget(undefined);
              setFindQuery(q);
            }}
            options={findOpts}
            onOptionsChange={(next) => {
              setFindTarget(undefined);
              setFindOpts(next);
            }}
            matchCount={chatSearchMatches.length}
            activeIndex={findIdx}
            error={chatSearchResult?.invalidRegex}
            status={chatSearchResult?.error ?? (chatSearchResult?.needsOlder
              ? findPageStatus ?? "正在定位历史消息…" : activeChatMatch ? findRangeStatus : undefined)}
            onNext={() => stepChatFind(1)}
            onPrev={() => stepChatFind(-1)}
            onClose={closeChatFind}
            placeholder="在对话中查找…"
            focusSeq={findFocusSeq}
          />
        </div>
      ) : null}
      <PeerReturn agentKey={agent.key} />
      <div className={`chat-scroll-wrap${showRail ? " has-turn-rail" : ""}`}>
        {showRail && (
          <ChatTurnRail rows={foldedRows} scrollRef={chatScrollRef} agents={turnRailAgents} origin={agent.key} splitRoot={turnRailSplitRoot}
            preceding={page.preceding} onRevealTurn={reveal} onBeforeJump={beforeJump} />
        )}
        <div
          ref={chatScrollRef}
          className="chat-scroll agent-chat"
          onScroll={onChatScroll}
          onPointerDown={() => { chatPointerDownRef.current = true; }}
          onPointerUp={(e) => {
            if (!stickRef.current && e.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) {
              syncReadingPosition(e.currentTarget, true);
            }
          }}
          onMouseDown={(e) => {
            const el = chatScrollRef.current;
            // Clicking or dragging near the right-edge native scrollbar immediately yields auto-pin.
            if (el && el.scrollHeight > el.clientHeight + CHAT_USER_SCROLL_UP_SLOP_PX) {
              const rect = el.getBoundingClientRect();
              if (e.clientX >= rect.right - 20) {
                peerExpandAnchorRef.current = null;
                stickRef.current = false;
                smoothScrollUntilRef.current = 0;
                historyInputRef.current = true;
                syncReadingPosition(el, true);
                setAtBottom(false);
              }
            }
          }}
          onPointerMove={(e) => {
            if (e.buttons) {
              chatPointerDownRef.current = true;
              historyInputRef.current = true;
              peerExpandAnchorRef.current = null;
              const el = chatScrollRef.current;
              if (el && el.scrollTop < prevScrollTopRef.current - CHAT_USER_SCROLL_UP_SLOP_PX) {
                stickRef.current = false; smoothScrollUntilRef.current = 0; syncReadingPosition(el, true); setAtBottom(false);
              }
            }
          }}
          onTouchMove={() => {
            historyInputRef.current = true;
            peerExpandAnchorRef.current = null;
            const el = chatScrollRef.current;
            if (el && el.scrollTop < prevScrollTopRef.current - CHAT_USER_SCROLL_UP_SLOP_PX) {
              stickRef.current = false; smoothScrollUntilRef.current = 0; syncReadingPosition(el, true); setAtBottom(false);
            }
          }}
          onKeyDown={(e) => {
            const upwardKey = ["ArrowUp", "PageUp", "Home"].includes(e.key);
            historyInputRef.current = upwardKey;
            if (["ArrowDown", "PageDown", "End", "ArrowUp", "PageUp", "Home"].includes(e.key)) peerExpandAnchorRef.current = null;
            if (upwardKey) {
              const el = chatScrollRef.current;
              if (el && el.scrollHeight > el.clientHeight + CHAT_USER_SCROLL_UP_SLOP_PX) {
                stickRef.current = false; smoothScrollUntilRef.current = 0;
                userWheelUpUntilRef.current = Date.now() + CHAT_USER_WHEEL_UP_GRACE_MS;
                syncReadingPosition(el, true); setAtBottom(false);
              }
            }
          }}
          onWheel={(e) => {
            programmaticScrollTopRef.current = null;
            historyInputRef.current = e.deltaY < 0;
            if (e.deltaY > 0 || (e.deltaY < 0 && Math.abs(e.deltaY) >= 16)) peerExpandAnchorRef.current = null;
            const el = chatScrollRef.current;
            if (e.deltaY < 0) {
              userWheelUpUntilRef.current = Date.now() + CHAT_USER_WHEEL_UP_GRACE_MS;
              smoothScrollUntilRef.current = 0;
              if (el && el.scrollHeight > el.clientHeight + CHAT_USER_SCROLL_UP_SLOP_PX) {
                stickRef.current = false; syncReadingPosition(el, true); setAtBottom(false);
              }
            } else if (e.deltaY > 0) {
              userWheelUpUntilRef.current = 0;
            }
            if (e.deltaY < 0 && el && !activeSub && !isPlainShellChat && initialPositionedRef.current && olderCursor && !loadingOlder && !loadOlderError && el.scrollTop <= CHAT_HISTORY_LOAD_EDGE_PX) {
              void loadOlderEvents();
            }
          }}
        >
          <div ref={chatColumnRef} className="t3-chat-column" data-chat-windowed="true">
          {!activeSub ? (
            <ChatHistoryTopStatus loadingOlder={!isPlainShellChat && loadingOlder} loadOlderError={!isPlainShellChat && loadOlderError} olderCursor={!isPlainShellChat ? olderCursor : null} hasLoadedOlder={!isPlainShellChat && hasLoadedOlder} hasRows={!isPlainShellChat && foldedRows.length > 0} clearedNoticeText={sessionClearedNotice && !sessionEnded ? sessionClearedNotice.text : undefined} onRetryOlder={() => void loadOlderEvents()} />
          ) : null}

          {!activeSub && isDormantAgent && wakingDormant ? (
            <div className="chat-compact-sep" role="status" aria-live="polite" data-testid="agent-dormant-waking">
              <span className="chat-compact-pill">
                <span className="act-spin" aria-hidden />
                <span>正在后台唤醒会话，历史记录可直接浏览与发送…</span>
              </span>
            </div>
          ) : null}

          {!activeSub && ((sessionEnded && !liveBusyAgent) || (exitedToShell && !agent.sessionKey)) && !showEmptyState ? (
            <div className="t3-blocked-bar" role="status" aria-live="polite" style={{ marginBottom: 10 }}>
              <span className="truncate">终端会话已退出或崩溃，旧对话记录已清空</span>
              <button type="button" className="t3-blocked-btn" onClick={() => selectMode("term")}>
                切到终端检查
              </button>
            </div>
          ) : null}

          {chatDomHibernated && !visible && stickRef.current ? null : !activeSub && !hasAnyRenderedRows && (coldAutoRetrying || retryingEvents) && !sessionEventsError ? (
            <div className="chat-top-status chat-recovery" role="status" aria-live="polite" data-testid="chat-cold-auto-retry-banner">
              <span className="act-spin" aria-hidden /><span>{COLD_START_AUTO_RETRY_BANNER_TEXT}</span>
              <PocketButton size="sm" variant="soft" disabled={retryingEvents} data-testid="chat-cold-retry-now-btn" onClick={handleRetrySessionEvents}>{retryingEvents ? "正在重试…" : "立即重试"}</PocketButton>
            </div>
          ) : showEmptyState ? (
            emptyNoticeKind === "events_error" || emptyNoticeKind === "uniflo_cooldown" ? (
              <div className={`chat-empty-recovery-card${emptyNoticeKind === "uniflo_cooldown" ? " is-cooldown" : " is-error"}`} role={emptyNoticeKind === "uniflo_cooldown" ? "status" : "alert"} aria-live="polite" data-testid="chat-empty-notice" data-empty-kind={emptyNoticeKind}>
                <div className="chat-empty-recovery-head">
                  <span className="chat-empty-recovery-icon" aria-hidden="true">{emptyNoticeKind === "uniflo_cooldown" ? <Clock size={15} /> : <AlertCircle size={15} />}</span>
                  <span className="chat-empty-recovery-title">{emptyNotice.title}</span>
                </div>
                {emptyNotice.detail ? <p className="chat-empty-recovery-detail" data-testid="chat-empty-detail">{emptyNotice.detail}</p> : null}
                <div className="chat-empty-recovery-actions">
                  <PocketButton size="sm" variant="soft" disabled={retryingEvents} data-testid="agent-chat-load-retry" onClick={handleRetrySessionEvents}><RefreshCw size={13} aria-hidden="true" /><span>{retryingEvents ? "正在重试…" : (emptyNotice.retryLabel ?? "重试加载")}</span></PocketButton>
                  {emptyNotice.showTerminalAction ? <PocketButton size="sm" variant="ghost" data-testid="chat-empty-terminal-btn" onClick={() => selectMode("term")}><Terminal size={13} aria-hidden="true" /><span>查看终端</span></PocketButton> : null}
                </div>
              </div>
            ) : (
              <ChatEmptyStateNotice descriptor={emptyNotice} loadingRevealed={chatInitialLoadingRevealed} loadingOlder={loadingOlder} retryingEvents={retryingEvents} retryBindLabel={emptyNoticeKind === "session_unbound" ? "重试关联" : undefined} onRetryEvents={handleRetrySessionEvents} onRetryBind={handleRetrySessionBind} onSwitchToTerminal={() => selectMode("term")} />
            )
          ) : (
            <>
              {page.before > 0 && <div ref={before} data-chat-spacer="before" aria-hidden="true" style={{ height: page.before, flex: "none" }} />}
              {isPlainShellChat && shellChat ? (
                <PlainShellChatTimeline preambleLines={shellChat.preambleLines} turns={shellChat.turns} unmatched={reconciled.unmatched} formatClock={clockStr} clipText={clip} onRetrySend={(id) => void retryFailedSend(id, agent.key)} onDismissSend={(id) => dismissOutgoingSend(agent.key, id)} />
              ) : (
                timelineSegments.map((seg, segIdx) =>
                  seg.kind === "rows" ? (
                    <ChatTimelineRows
                      key={seg.id}
                      rows={seg.rows}
                      subs={activeSub ? activeChildSubs : subs}
                      isWorking={page.tail && busyHere && segIdx === lastRowsSegIdx}
                      liveTurn={page.tail && turn?.owner && seg.rows.includes(turn.owner) ? turn : null}
                      agentErrored={Boolean(!activeSub && agent.errored)}
                      isVisible={isChatVisible}
                      isTailSegment={page.tail && segIdx === lastRowsSegIdx}
                      activeQuestionCallId={questionDeck?.callId ?? null}
                      sessionScopeKey={liveArrivalScopeKey}
                      freshLiveIds={freshLiveIds}
                      agentKey={agent.key}
                      deviceId={agent.deviceId}
                      cwd={agent.cwd}
                      onOpenSub={handleTimelineOpenSub}
                      onOpenSubAside={handleTimelineOpenSubAside}
                      onOpenFile={handleTimelineOpenFile}
                      onSwitchToTerminal={handleTimelineSwitchToTerminal}
                      onDismissCommandPanel={agent.subscreen && !activeSub && !agent.interaction ? handleTimelineDismissCommandPanel : undefined}
                      onRewindToMessage={!agent.isShell && !activeSub ? handleRewindToMessage : undefined}
                    />
                  ) : seg.kind === "receipt" ? (
                    <div key={seg.sendKey} data-send-key={seg.sendKey} data-chat-pos={seg.row.pos} data-turn-row-id={seg.row.id} className="bubble-row user">
                      <UserRowItem row={seg.row} agentKey={agent.key} deviceId={agent.deviceId} cwd={agent.cwd}
                        isWorking={isTurnBusy} onOpenFile={handleTimelineOpenFile}
                        onRewindToMessage={!agent.isShell && !activeSub ? handleRewindToMessage : undefined} />
                    </div>
                  ) : seg.kind === "captured" ? (
                    <CommandResultCard
                      key={seg.cap.id}
                      command={seg.cap.command}
                      text={seg.cap.output}
                      isError={seg.cap.isError}
                      panelState={seg.cap.panelState}
                      ts={seg.cap.ts}
                      onSwitchToTerminal={() => selectMode("term")}
                      onDismissPanel={() => void closeInteractiveCommandPanel(agent, seg.cap.id)}
                      onDismissCard={() => dismissCapturedCommand(agent.key, seg.cap.id)}
                    />
                  ) : (() => {
                    const parsedOut = parseOutgoingMessageSegments(
                      seg.send.text,
                      seg.send.attachments,
                      seg.send.uploadedPaths,
                      seg.send.attachmentPlaceholders,
                    );
                    const hasTextSegment = parsedOut.segments.some((s) => s.kind === "text");
                    const hasInlineMedia = parsedOut.hasInlineImages || Boolean(parsedOut.hasInlineVideos);
                    const remainingImgAtts = seg.send.attachments.filter(
                      (a) => a.kind === "image" && a.previewUrl && !parsedOut.consumedAttachmentIds.has(a.id),
                    );
                    const remainingVidAtts = seg.send.attachments.filter(
                      (a) =>
                        a.kind === "video" &&
                        (a.previewUrl || a.hostRef) &&
                        !parsedOut.consumedAttachmentIds.has(a.id),
                    );
                    const fileAtts = seg.send.attachments.filter(
                      (a) =>
                        !(a.kind === "image" && (a.previewUrl || parsedOut.consumedAttachmentIds.has(a.id))) &&
                        !(a.kind === "video" && (a.previewUrl || a.hostRef || parsedOut.consumedAttachmentIds.has(a.id))),
                    );
                    const trailingOutImgs = !remainingImgAtts.length
                      ? extractImageTargets(seg.send.uploadedPaths ?? []).filter(
                          (t) => !parsedOut.consumedPaths.has(t),
                        )
                      : [];
                    const trailingOutVids = !remainingVidAtts.length
                      ? extractVideoTargets(seg.send.uploadedPaths ?? []).filter(
                          (t) => !parsedOut.consumedPaths.has(t),
                        )
                      : [];
                    const hasAnyRenderedMedia =
                      hasInlineMedia ||
                      remainingImgAtts.length > 0 ||
                      remainingVidAtts.length > 0 ||
                      trailingOutImgs.length > 0 ||
                      trailingOutVids.length > 0;
                    const syncedPastSend =
                      seg.send.state === "sent" &&
                      displayedEvents.some((ev) => ev.kind !== "system" && ev.ts >= seg.send.ts - 1000);
                    const slashActionForBubble =
                      seg.send.state === "sent" && seg.send.text.trim().startsWith("/")
                        ? classifySlashAction(seg.send.text, agent.harness, {
                            hasAttachments: seg.send.attachedCount > 0,
                          })
                        : null;
                    const isNonTurnSlashSend = Boolean(
                      slashActionForBubble && !slashActionForBubble.expectsAssistantReply,
                    );
                    const renderOutgoingItems = (
                      items: Extract<(typeof parsedOut.segments)[number], { kind: "images" }>["items"],
                      inline: boolean,
                      fallbackPath?: boolean,
                    ) => (
                      <div className={`chat-img-strip${inline ? " is-inline" : ""}`}>
                        {items.map((item, itemIdx) =>
                          item.kind === "preview" ? (
                            <span key={item.id} className="chat-img-card" title={item.name}>
                              <img src={item.url} alt={item.name} />
                            </span>
                          ) : (
                            <ChatInlineImageThumb
                              key={`${item.target}-${itemIdx}`}
                              target={item.target}
                              agentKey={agent.key}
                              deviceId={agent.deviceId}
                              cwd={agent.cwd}
                              fallbackPath={fallbackPath}
                              onOpenFile={(target) => openAgentFileTarget(agent, target)}
                            />
                          ),
                        )}
                      </div>
                    );
                    const uploadPctMatch =
                      seg.send.state === "sending" && seg.send.progressText
                        ? /(\d{1,3})%/.exec(seg.send.progressText)
                        : null;
                    const uploadPct = uploadPctMatch ? Number(uploadPctMatch[1]) : undefined;
                    const renderOutgoingVideos = (
                      items: Extract<(typeof parsedOut.segments)[number], { kind: "videos" }>["items"],
                      inline: boolean,
                    ) => (
                      <div className={`chat-video-strip${inline ? " is-inline" : ""}`}>
                        {items.map((item, itemIdx) =>
                          item.kind === "preview" ? (
                            <ChatInlineVideoCard
                              key={item.id}
                              target={item.target || item.name}
                              name={item.name}
                              previewUrl={item.url}
                              sizeBytes={item.size}
                              agentKey={agent.key}
                              deviceId={agent.deviceId}
                              cwd={agent.cwd}
                              uploading={seg.send.state === "sending"}
                              uploadPct={uploadPct}
                              onOpenFile={item.target ? (target) => openAgentFileTarget(agent, target) : undefined}
                            />
                          ) : (
                            <ChatInlineVideoCard
                              key={`${item.target}-${itemIdx}`}
                              target={item.target}
                              name={item.name}
                              sizeBytes={item.size}
                              agentKey={agent.key}
                              deviceId={agent.deviceId}
                              cwd={agent.cwd}
                              uploading={seg.send.state === "sending"}
                              uploadPct={uploadPct}
                              onOpenFile={(target) => openAgentFileTarget(agent, target)}
                            />
                          ),
                        )}
                      </div>
                    );
                    return (
                      <div key={seg.send.id} data-send-key={seg.send.id} className="bubble-row user">
                        {hasTextSegment ? (
                          <div className="bubble user">
                            <div className="user-msg-body">
                              {hasInlineMedia
                                ? parsedOut.segments.map((part, partIdx) =>
                                    part.kind === "text" ? (
                                      <div key={`ot-${partIdx}`} className="user-msg-text">
                                        {part.text}
                                      </div>
                                    ) : part.kind === "videos" ? (
                                      <div key={`ov-${partIdx}`}>
                                        {renderOutgoingVideos(part.items, true)}
                                      </div>
                                    ) : (
                                      <div key={`oi-${partIdx}`}>
                                        {renderOutgoingItems(part.items, true, part.replacedLine)}
                                      </div>
                                    ),
                                  )
                                : seg.send.text}
                            </div>
                          </div>
                        ) : hasInlineMedia ? (
                          parsedOut.segments.map((part, partIdx) =>
                            part.kind === "images" ? (
                              <div key={`oi-${partIdx}`}>
                                {renderOutgoingItems(part.items, false, part.replacedLine)}
                              </div>
                            ) : part.kind === "videos" ? (
                              <div key={`ov-${partIdx}`}>
                                {renderOutgoingVideos(part.items, false)}
                              </div>
                            ) : null,
                          )
                        ) : null}
                        {trailingOutImgs.length > 0 ? (
                          <InlineImageStrip
                            targets={trailingOutImgs}
                            agentKey={agent.key}
                            deviceId={agent.deviceId}
                            cwd={agent.cwd}
                            onOpenFile={(target) => openAgentFileTarget(agent, target)}
                          />
                        ) : remainingImgAtts.length > 0 ? (
                          <div className="chat-img-strip">
                            {remainingImgAtts.map((att) => (
                              <span key={att.id} className="chat-img-card" title={att.name}>
                                <img src={att.previewUrl} alt={att.name} />
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {trailingOutVids.length > 0 ? (
                          <InlineVideoStrip
                            targets={trailingOutVids}
                            agentKey={agent.key}
                            deviceId={agent.deviceId}
                            cwd={agent.cwd}
                            onOpenFile={(target) => openAgentFileTarget(agent, target)}
                          />
                        ) : remainingVidAtts.length > 0 ? (
                          <div className="chat-video-strip">
                            {remainingVidAtts.map((att) => (
                              <ChatInlineVideoCard
                                key={att.id}
                                target={att.hostRef || att.name}
                                name={att.name}
                                previewUrl={att.previewUrl}
                                sizeBytes={att.size}
                                agentKey={agent.key}
                                deviceId={agent.deviceId}
                                cwd={agent.cwd}
                                uploading={seg.send.state === "sending"}
                                uploadPct={uploadPct}
                                onOpenFile={att.hostRef ? (target) => openAgentFileTarget(agent, target) : undefined}
                              />
                            ))}
                          </div>
                        ) : null}
                        {fileAtts.length > 0 ? (
                          <div className="chat-att-list" title={fileAtts.map((a) => a.name).join("\n")}>
                            {fileAtts.map((att) => (
                              <span key={att.id} className="chat-attach-note row" style={{ gap: 5 }}>
                                <Paperclip size={11} />
                                <span className="truncate">{att.name}</span>
                              </span>
                            ))}
                          </div>
                        ) : seg.send.attachedCount > 0 && !hasAnyRenderedMedia && !(seg.send.uploadedPaths?.length) ? (
                          <div className="chat-attach-note row" style={{ gap: 5 }} title={seg.send.attachedNames.join("\n")}>
                            <Paperclip size={12} />
                            <span>已附带 {seg.send.attachedCount} 个文件/图片</span>
                          </div>
                        ) : null}
                        <div className={`bubble-send-meta${seg.send.state === "failed" ? " error" : ""}`}>
                          <span>
                            {seg.send.state === "sending"
                              ? `${clockStr(seg.send.ts)} · ${seg.send.progressText || "发送中…"}`
                              : seg.send.state === "failed"
                                ? `${clockStr(seg.send.ts)} · 发送失败${seg.send.error ? `：${clip(seg.send.error, 40)}` : ""}`
                                : seg.send.state === "queued_terminal"
                                  ? `${clockStr(seg.send.ts)} · 终端排队中 · 本轮结束后自动处理`
                                  : syncedPastSend
                                    ? clockStr(seg.send.ts)
                                    : isNonTurnSlashSend
                                      ? `${clockStr(seg.send.ts)} · 已发送到终端`
                                      : `${clockStr(seg.send.ts)} · 等待会话同步…`}
                          </span>
                          {seg.send.state === "failed" ? (
                            <>
                              <button
                                type="button"
                                className="bubble-meta-btn primary"
                                onClick={() => void retryFailedSend(seg.send.id, agent.key)}
                              >
                                重发
                              </button>
                              <button
                                type="button"
                                className="bubble-meta-btn"
                                onClick={() => dismissOutgoingSend(agent.key, seg.send.id)}
                              >
                                删掉
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>
                    );
                  })(),
                )
              )}
              {page.after > 0 && <div ref={after} data-chat-spacer="after" aria-hidden="true" style={{ height: page.after, flex: "none" }} />}
            </>
          )}

          {turn ? (
            <AgentTurnStatus key={threadScope} turn={turn} active={isChatVisible} />
          ) : agent.errored ? (
            <ChatAgentErrorCard
              statusNote={agent.statusNote}
              onRetry={() => submitComposerRef.current("继续")}
              onOpenTerminal={() => selectMode("term")}
              onOpenQuotas={() => openSettingsFrame("quotas")}
              {...quotaErrorRecoveryProps}
            />
          ) : canShowPendingResponse(inputStatus, Boolean(hasSending || reconciled.awaitingReply)) ? (
            <div className="t3-working-row" role="status" aria-live="polite">
              <span className="act-spin" aria-hidden />
              <span className="t3-live-shine">{hasSending ? "正在发送…" : "等待响应…"}</span>
            </div>
          ) : awaitingInput && !questionDeck && (!shouldPollAskChoices || choiceLines) ? (
            <div className="t3-blocked-bar" role="status" aria-live="polite">
              <span className="truncate">
                {prompt?.interaction?.kind === "permission" ? "等待确认授权" : "等待确认或输入"}
                {prompt?.interaction?.prompt ? ` · ${clip(prompt.interaction.prompt, 48)}` : ""}
              </span>
              <PocketButton size="sm" variant="ghost" onClick={() => selectMode("term")}>切到终端</PocketButton>
            </div>
          ) : null}
          {activeSub && activeSubOptimistic.length > 0 ? (
            <>
              {activeSubOptimistic.map((item) => (
                <div key={item.id} className="sub-optimistic-pill" role="status">
                  <div className="sub-optimistic-meta">
                    <Send size={11} />
                    <span>
                      {item.delivery === "direct"
                        ? `已直达 ${item.targetLabel}`
                        : item.queued
                          ? `已排队等待主协调者转达 → ${item.targetLabel}`
                          : `已转交主协调者 → ${item.targetLabel}`}
                    </span>
                  </div>
                  <div className="sub-optimistic-body">{item.text}</div>
                </div>
              ))}
            </>
          ) : null}
          </div>
        </div>

        {!atBottom && hasAnyRenderedRows ? (
          <button type="button" className="chat-jump-bottom" onClick={() => scrollToBottom(true)}>
            <ArrowDown size={13} />
            <span>{unreadCount > 0 ? `${unreadCount} 条新消息` : "回到底部"}</span>
          </button>
        ) : null}
      </div>

      {/* Composer or Interactive Subagent / Swarm Worker Composer */}
      {activeSub ? (
        <SubagentComposerBar
          key={`${agent.key}:${activeSub.key}`}
          agent={agent}
          current={activeSub}
          onOpenAside={() => {
            openSubAsideView(activeSub, subTrail.slice(0, -1));
            goRootSub();
          }}
          onBackMain={goRootSub}
          onSentOptimistic={(notice) => {
            setSubOptimisticNotices((prev) => [...prev.slice(-9), notice]);
            requestAnimationFrame(() => scrollToBottom(true));
          }}
        />
      ) : (
        <div ref={composerShellRef} className="t3-composer-shell">
        {autoResumePending ? (
          <div className="auto-resume-banner" data-testid="auto-resume-banner" role="status">
            <span className="auto-resume-banner-copy truncate">
              <RefreshCw size={12} className="spin" aria-hidden="true" />
              <span className="truncate">
                检测到临时错误（{autoResumePending.summary}），{autoResumePending.remainSec}s 后自动续跑（{autoResumePending.attempt}/{AUTO_RESUME_MAX_RETRIES}）
              </span>
            </span>
            <span className="auto-resume-banner-actions">
              <button
                type="button"
                className="auto-resume-act-btn"
                onClick={() => {
                  autoResumeHandledErrorIdRef.current = autoResumePending.errorId;
                  cancelPendingAutoResume();
                  submitComposerRef.current(AUTO_RESUME_PROMPT);
                }}
              >
                立即续跑
              </button>
              <button
                type="button"
                className="auto-resume-act-btn"
                onClick={() => {
                  autoResumeHandledErrorIdRef.current = autoResumePending.errorId;
                  cancelPendingAutoResume();
                }}
              >
                取消
              </button>
            </span>
          </div>
        ) : null}
        {!isPlainShellChat ? (
          <ChatRuntimePinBar
            agent={agent}
            visible={visible && activeMode === "chat"}
            fallbackTodoList={fallbackTodoList}
            onStateChange={handlePinBarStateChange}
            onOpenInspector={(tab) => {
              if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("pocket:open-runtime-inspector", { detail: { agentKey: agent.key, tab } }));
            }}
          />
        ) : null}
        {agent.subscreen ? (
          <div className="subscreen-recovery-banner" role="status" aria-live="polite" data-testid="subscreen-recovery-banner">
            <div className="subscreen-recovery-copy">
              <Terminal size={13} />
              <span className="truncate">
                终端正停留在子面板（发送消息时会自动按 Esc 返回，或点此立即退出面板）
              </span>
            </div>
            <div className="subscreen-recovery-actions">
              <PocketButton
                size="sm"
                variant="soft"
                disabled={dismissingSubscreen}
                onClick={() => {
                  if (dismissingSubscreen) return;
                  setDismissingSubscreen(true);
                  void rpcCall(agent.deviceId, "terminal.keys", { agent: agent.key, keys: ["esc"] })
                    .then(() => toast("已向终端发送 Esc 退出子面板"))
                    .catch((e) => toast((e as Error)?.message || "退出终端面板失败", true))
                    .finally(() => setDismissingSubscreen(false));
                }}
              >
                <span>{dismissingSubscreen ? "退出中…" : "退出终端面板"}</span>
              </PocketButton>
            </div>
          </div>
        ) : null}
        {btwTurns.length > 0 ? (
          <BtwSideDrawer
            turns={btwTurns}
            agent={agent}
            mainRunning={isTurnBusy}
            onAskAgain={() => {
              setSlashDismissedFor(null);
              setChipDismissedPrefix(null);
              if (!/^\/btw(?:\s|$)/i.test(text)) {
                setText(text.trim() ? `/btw ${text.trim()}` : "/btw ");
              }
              requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
            }}
            onDismiss={(turnId) => dismissBtwTurn(agent.key, turnId)}
            onOpenFile={(target) => {
              void openAgentFileTarget(agent, target);
            }}
          />
        ) : null}
        {questionDeck ? (
          <AskQuestionDeck
            deck={questionDeck}
            onSelectKey={key => submitChoice("select", key)}
            onSubmitWriteIn={(key, text) => submitChoice("writein", key, text)}
            onSendRawKey={key => {
              if (key === "enter" || key === "esc" || key === "left" || key === "right") return submitChoice(key, key);
            }}
            onDismiss={() => {
              logAction("ask", "ask.dismiss", { callId: questionDeck.callId ?? null });
              setDismissedAskCallId(actionOwner);
              setChoiceScreen(null);
            }}
            onOpenTerminal={() => selectMode("term")}
          />
        ) : null}
        <div ref={composerCardRef} className={`composer-card has-hint${dragOver ? " drop-over" : ""}${isTurnBusy ? " is-busy" : ""}`} style={{ position: "relative" }}>
          {focused ? <SpatialHint shortcut="focusComposer" corner="top-right" /> : null}
          {slashOpen && visible && activeMode === "chat" ? (
            <SlashCommandPopup
              commands={matchedSlash}
              selectedIndex={slashIdx}
              category={slashCategory}
              onCategoryChange={setSlashCategory}
              onHoverIndex={setSlashIdx}
              onPick={(cmd) => pickSlashCommand(cmd, true)}
              harnessLabel={agent.harness}
              anchorRef={composerCardRef}
            />
          ) : null}
          {pendingSwitch ? (
            <div className="composer-switch-banner" role="status" aria-live="polite">
              <ModelBrandIcon model={pendingSwitch.modelId || pendingSwitch.label} size={13} />
              <span className="composer-switch-title">
                {pendingSwitch.failure ? "未切换" : pendingSwitch.applying ? "切换中…" : "下轮生效"}
              </span>
              <span className="composer-switch-target truncate" title={pendingSwitch.failure || pendingSwitch.label}>
                {pendingSwitch.failure || pendingSwitch.label}
              </span>
              {pendingSwitch.failure && (!pendingSwitch.target || matchesSwitchTarget(pendingSwitch.target, agent)) ? (
                <button type="button" className="composer-queue-ic" aria-label={`重试切换为${pendingSwitch.label}`}
                  title={`重试切换为${pendingSwitch.label}`} onClick={() => void runModelOrThinkingSwitch(pendingSwitch)}>
                  <RefreshCw size={12} />
                </button>
              ) : null}
              {!pendingSwitch.applying && <button
                type="button"
                className="composer-queue-ic"
                aria-label="取消待切换模型"
                title="取消待切换"
                onClick={() => cancelPendingModelSwitch(agent.key)}
              >
                <X size={12} />
              </button>}
            </div>
          ) : null}
          {stashedDrafts.length > 0 ? (
            <div className="composer-queue-shelf" role="status" aria-live="polite" data-testid="stashed-unsent-draft-banner">
              <div className="composer-queue-head">
                <span className="composer-queue-title">已暂存未发草稿 · {stashedDrafts.length} 条</span>
                <span className="composer-queue-hint">{stashedDrafts.some((d) => isStashedDraftIdentityPending(d, agent)) ? "原会话身份确认中，确认后可恢复" : "不会自动发送，可按需恢复或丢弃"}</span>
              </div>
              {stashedDrafts.map((d) => {
                const sessionMismatch = isStashedDraftSessionMismatch(d, agent);
                const canRestore = canRestoreStashedUnsentDraft(d, agent);
                const attSuffix = d.attachments.length > 0 ? `（含 ${d.attachments.length} 附件）` : "";
                return (
                  <div key={d.id} className="composer-queue-item">
                    <span className="composer-queue-text" title={d.text}>
                      {sessionMismatch ? "原会话草稿（已切换会话）：" : !canRestore ? "等待原会话确认：" : ""}
                      {d.text || "（仅附件）"}
                      {attSuffix}
                    </span>
                    <div className="composer-queue-actions">
                      <button
                        type="button"
                        className="composer-queue-steer subtle"
                        title="恢复这条未发草稿到输入框"
                        disabled={!canRestore}
                        onClick={() => {
                          const hasCur = Boolean(text.trim() || attachments.length > 0);
                          const restored = popStashedUnsentDraftForEdit(agent.key, {
                            id: d.id,
                            expectedSessionKey: agent.sessionKey,
                            expectedProgramPid: agent.programPid,
                            exitedToShell: Boolean(agent.exitedToShell || agent.isShell),
                          });
                          if (!restored) {
                            toast("原会话尚未确认或已切换，已保留暂存草稿未覆盖输入框", true);
                            return;
                          }
                          if (hasCur) stashUnsentDraftForEdit(agent.key, text, attachments, agent.sessionKey, agent.programPid);
                          bindRestoredComposerDraftTarget(agent.key, snapshotDesktopDeliveryTarget({ deviceId: agent.deviceId, harness: agent.harness, sessionKey: restored.sessionKey ?? agent.sessionKey, programPid: restored.programPid ?? agent.programPid, isShell: agent.isShell, exitedToShell: agent.exitedToShell }));
                          prevComposerInputRef.current = restored.text;
                          attachmentsRef.current = restored.attachments;
                          composer.applyValue(restored.text, restored.text.length, true);
                          setText(restored.text);
                          setAttachments(restored.attachments);
                          requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
                        }}
                      >
                        恢复草稿
                      </button>
                      <button type="button" className="composer-queue-ic" aria-label="丢弃暂存草稿" title="丢弃这条暂存草稿" onClick={() => clearStashedUnsentDraft(agent.key, { id: d.id, revoke: true })}><X size={12} /></button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
          {totalQueuedCount > 0 ? (
            <div className="composer-queue-shelf" aria-label="排队中的消息">
              <div className="composer-queue-head">
                <span className="composer-queue-title">排队中 · {totalQueuedCount} 条</span>
                <span className="composer-queue-hint">
                  {!hostOnline
                    ? "电脑离线，上线后自动发送"
                    : awaitingInput
                      ? "等待确认，点「立即发送」可直接送入"
                      : "当前轮结束后依次自动发送"}
                </span>
              </div>
              {queued.map((q, idx) => {
                const imgAtts = q.attachments.filter((a) => a.kind === "image" && a.previewUrl);
                return (
                  <div key={q.id} className="composer-queue-item">
                    <span className="composer-queue-idx">{idx + 1}</span>
                    {imgAtts.slice(0, 2).map((att) => (
                      <img key={att.id} src={att.previewUrl} alt={att.name} className="composer-queue-thumb" />
                    ))}
                    <span className="composer-queue-text" title={q.pausedReason ? `${q.pausedReason} · ${q.text}` : q.text}>
                      {q.pausedReason ? `已暂停（${q.pausedReason}）：` : ""}{q.text || "（仅附件）"}
                    </span>
                    {q.attachments.length > imgAtts.length ? (
                      <span className="composer-queue-att">+{q.attachments.length - imgAtts.length} 附件</span>
                    ) : null}
                    <div className="composer-queue-actions">
                      <button
                        type="button"
                        className="composer-queue-steer"
                        disabled={Boolean(q.pausedReason)}
                        title={q.pausedReason ? `${q.pausedReason}（请先编辑或删掉）` : "不打断当前轮，直接插队发送"}
                        onClick={() => {
                          void steerQueuedPromptNow(agent, q.id).then((ok) => {
                            if (!ok) {
                              const cur = chatQueueStore.get().queuedByAgent[agent.key]?.find((x) => x.id === q.id);
                              if (cur?.pausedReason) toast(cur.pausedReason, true);
                            }
                          });
                        }}
                      >
                        插队
                      </button>
                      {isTurnBusy ? (
                        <button
                          type="button"
                          className="composer-queue-steer subtle"
                          disabled={Boolean(q.pausedReason)}
                          title={q.pausedReason ? `${q.pausedReason}（请先编辑或删掉）` : "打断当前轮并立即发送"}
                          onClick={() => {
                            void interruptAndSendQueuedPrompt(agent, q.id).then((ok) => {
                              if (!ok) {
                                const cur = chatQueueStore.get().queuedByAgent[agent.key]?.find((x) => x.id === q.id);
                                if (cur?.pausedReason) toast(cur.pausedReason, true);
                              }
                            });
                          }}
                        >
                          打断
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="composer-queue-ic"
                        aria-label="编辑这条排队消息"
                        title="放回输入框编辑"
                        onClick={() => {
                          const hasUnsent = Boolean(text.trim() || attachments.length > 0);
                          if (hasUnsent && !canStashUnsentDraftForEdit(agent.key)) {
                            if (typeof toast === "function") toast("暂存草稿已达上限，请先处理已暂存草稿后再编辑排队消息", true);
                            return;
                          }
                          const popped = popQueuedPromptForEdit(agent.key, q.id);
                          if (!popped) return;
                          if (hasUnsent) {
                            stashUnsentDraftForEdit(agent.key, text, attachments, agent.sessionKey, agent.programPid);
                          }
                          clearRestoredComposerDraftTarget(agent.key);
                          prevComposerInputRef.current = popped.text;
                          attachmentsRef.current = popped.attachments;
                          composer.applyValue(popped.text, popped.text.length, true);
                          setText(popped.text);
                          setAttachments(popped.attachments);
                          requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                      {idx > 0 ? (
                        <button
                          type="button"
                          className="composer-queue-ic"
                          aria-label="移到最前"
                          title="移到队列最前"
                          onClick={() => moveQueuedPromptToTop(agent.key, q.id)}
                        >
                          <ArrowUp size={12} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="composer-queue-ic"
                        aria-label="移出排队"
                        title="移除"
                        onClick={() => removeQueuedPrompt(agent.key, q.id)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
              {terminalQueuedItems.length > 0 ? (
                terminalQueuedItems.map((qText, idx) => {
                  const qImgs = extractImageTargets([qText]);
                  return (
                    <div key={`shelf-term-q-${idx}-${qText.slice(0, 24)}`} className="composer-queue-item">
                      <span className="composer-queue-idx">终端</span>
                      <span className="composer-queue-text" title={qText}>
                        {qText}
                      </span>
                      {qImgs.length > 0 ? (
                        <span className="composer-queue-att" title={qImgs.join("\n")}>
                          图片 ×{qImgs.length}
                        </span>
                      ) : null}
                      <div className="composer-queue-actions">
                        {agent.source === "hc" && idx === 0 ? (
                          <button
                            type="button"
                            className="composer-queue-steer"
                            title="立即注入到当前轮 (Alt+M)"
                            onClick={() => void injectTerminalQueuedNow(agent, qText).catch((e) => toast((e as Error).message, true))}
                          >
                            立即注入
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="composer-queue-ic"
                          aria-label="中断当前轮"
                          title="中断当前轮"
                          onClick={interruptTurn}
                        >
                          <Square size={11} />
                        </button>
                      </div>
                    </div>
                  );
                })
              ) : rawTerminalQueued.length === 0 && (agent.queued ?? 0) > injectedTerminalTexts.size ? (
                <div className="composer-queue-item">
                  <span className="composer-queue-idx">终端</span>
                  <span className="composer-queue-text" title={agent.queuedText || ""}>
                    终端输入区排队 · {agent.queued} 条{agent.queuedText ? `：${agent.queuedText}` : ""}
                  </span>
                  <div className="composer-queue-actions">
                    {agent.source === "hc" ? (
                      <button
                        type="button"
                        className="composer-queue-steer"
                        title="立即注入到当前轮 (Alt+M)"
                        onClick={() => void injectTerminalQueuedNow(agent, agent.queuedText || "").catch((e) => toast((e as Error).message, true))}
                      >
                        立即注入
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="composer-queue-ic"
                      aria-label="中断当前轮"
                      title="中断当前轮"
                      onClick={interruptTurn}
                    >
                      <Square size={11} />
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files?.length) void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <DropRail
            items={attachments}
            onRemove={removeAttachment}
            onOpenFile={(item) => {
              if (item.openPath) {
                openFileTab(item.openAgentKey || agent.key, item.openPath, item.name, {
                  absPath: item.hostRef && item.hostRef.startsWith("/") ? item.hostRef : undefined,
                });
                return;
              }
              if (item.hostRef) {
                openAgentFileTarget(agent, item.hostRef);
              }
            }}
          />
          <div
            ref={composerWrapRef}
            className={`composer-input-wrap${leadingSlash ? (slashChipLayout.stacked ? " has-slash-stacked" : " has-slash-inline") : ""}`}
            style={
              leadingSlash && !slashChipLayout.stacked && slashChipLayout.indentPx > 0
                ? ({ "--slash-chip-indent": `${slashChipLayout.indentPx}px` } as CSSProperties)
                : undefined
            }
          >
            {leadingSlash ? (
              <span
                ref={slashChipSlotRef}
                className="composer-slash-chip-slot"
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest(".composer-slash-x")) return;
                  e.preventDefault();
                  const ta = composer.textareaRef.current;
                  if (ta) {
                    ta.focus({ preventScroll: true });
                    ta.setSelectionRange(0, 0);
                  }
                }}
              >
                <ComposerSlashChip
                  command={leadingSlash.command}
                  onUnwrap={() => {
                    if (!leadingSlash.rest) {
                      setText(leadingSlash.rawToken);
                      setSlashDismissedFor(leadingSlash.rawToken);
                    } else {
                      setChipDismissedPrefix(leadingSlash.rawToken);
                    }
                    requestAnimationFrame(() => composer.textareaRef.current?.focus({ preventScroll: true }));
                  }}
                />
              </span>
            ) : null}
            <div className={`composer-textarea-stage${showAttBackdrop ? " has-att-highlights" : ""}`}>
              <textarea
                {...composer.textareaProps}
                spellCheck={false}
                onScroll={(e) => {
                  if (hasAttMirror && attBackdropRef.current) {
                    syncComposerMirrorGeometry(e.currentTarget, attBackdropRef.current);
                  }
                  if (slashChipSlotRef.current && !slashChipLayout.stacked) {
                    const st = e.currentTarget.scrollTop;
                    slashChipSlotRef.current.style.transform = st > 0 ? `translateY(${-st}px)` : "";
                  }
                }}
                onMouseDown={() => {
                  composerSelectionEpochRef.current += 1;
                  composerPointerDownRef.current = true;
                  composerPointerSelectRef.current = true;
                }}
                onMouseUp={(e) => {
                  composerPointerDownRef.current = false;
                  composerPointerSelectRef.current = true;
                  snapComposerCaret(e.currentTarget, "click");
                  requestAnimationFrame(() => {
                    composerPointerSelectRef.current = false;
                  });
                }}
                onSelect={(e) => {
                  // Mid-drag selections are left alone; mouseup handles click snap.
                  if (composerPointerDownRef.current) return;
                  snapComposerCaret(e.currentTarget, composerPointerSelectRef.current ? "click" : "nav");
                }}
                onKeyDown={(e) => {
                if (
                  e.key === "ArrowLeft" ||
                  e.key === "ArrowRight" ||
                  e.key === "ArrowUp" ||
                  e.key === "ArrowDown" ||
                  e.key === "Home" ||
                  e.key === "End" ||
                  e.key === "PageUp" ||
                  e.key === "PageDown"
                ) {
                  composerSelectionEpochRef.current += 1;
                }
                if (composer.isImeGuarded(e)) {
                  composer.textareaProps.onKeyDown(e);
                  return;
                }
                if (slashOpen && matchedSlash.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashIdx((i) => (i + 1) % matchedSlash.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashIdx((i) => (i - 1 + matchedSlash.length) % matchedSlash.length);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setSlashDismissedFor(text);
                    return;
                  }
                  if (e.key === "Tab") {
                    e.preventDefault();
                    const picked = matchedSlash[Math.min(slashIdx, matchedSlash.length - 1)];
                    if (picked) pickSlashCommand(picked, false);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
                    e.preventDefault();
                    const picked = matchedSlash[Math.min(slashIdx, matchedSlash.length - 1)];
                    if (picked) pickSlashCommand(picked, true);
                    return;
                  }
                } else if (slashOpen && e.key === "Escape") {
                  e.preventDefault();
                  setSlashDismissedFor(text);
                  return;
                } else if (usageOpen && e.key === "Escape") {
                  e.preventDefault();
                  closeUsageView();
                  return;
                }
                if (
                  (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                  !e.shiftKey &&
                  !e.altKey &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  !slashOpen &&
                  !usageOpen &&
                  !modelMenuMode
                ) {
                  const direction: ComposerHistoryDirection = e.key === "ArrowUp" ? "up" : "down";
                  const el = e.currentTarget;
                  const isBrowsing = promptHistoryStateRef.current.cursor >= 0;
                  if (
                    canCycleHistoryAtCaret(
                      el.value,
                      el.selectionStart ?? 0,
                      el.selectionEnd ?? 0,
                      direction,
                      isBrowsing,
                    )
                  ) {
                    const history = buildMergedPromptHistory(agent.key, foldedRows, outgoing, queued);
                    const currentFullText = readComposerFullText();
                    const stepped = stepComposerHistory(
                      promptHistoryStateRef.current,
                      direction,
                      history,
                      currentFullText,
                    );
                    if (stepped.handled) {
                      e.preventDefault();
                      promptHistoryStateRef.current = stepped.nextState;
                      const nextFullText = stepped.nextText;
                      const nextParsedChip =
                        !agent.isShell && !activeSub
                          ? parseLeadingSlashToken(nextFullText, allSlashCommands)
                          : null;
                      const nextTextareaVal = nextParsedChip ? nextParsedChip.rest : nextFullText;
                      const caretPos = computeHistoryCaretPosition(nextTextareaVal, direction);
                      setChipDismissedPrefix(null);
                      setSlashDismissedFor(nextFullText.startsWith("/") ? nextFullText : null);
                      prevComposerInputRef.current = nextTextareaVal;
                      composer.applyValue(nextTextareaVal, caretPos, true);
                      setText(nextFullText);
                      return;
                    }
                  }
                }
                if (
                  leadingSlash &&
                  e.key === "Backspace" &&
                  e.currentTarget.selectionStart === 0 &&
                  e.currentTarget.selectionEnd === 0
                ) {
                  e.preventDefault();
                  if (!leadingSlash.rest) {
                    setText(leadingSlash.rawToken);
                    setSlashDismissedFor(leadingSlash.rawToken);
                  } else {
                    setChipDismissedPrefix(leadingSlash.rawToken);
                  }
                  return;
                }
                const navDir: "left" | "right" | null =
                  (e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.metaKey && !e.ctrlKey
                    ? e.key === "ArrowLeft"
                      ? "left"
                      : "right"
                    : e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "f" || e.key === "F")
                      ? "right"
                      : e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "b" || e.key === "B")
                        ? "left"
                        : null;
                if (navDir && liveAttachmentTokens.size > 0) {
                  composer.cancelStaleComposition();
                  const el = e.currentTarget;
                  const tokens = findStagedAttachmentTokens(el.value, liveAttachmentTokens);
                  const step = computeArrowStepAcrossTokens(
                    el.value,
                    tokens,
                    el.selectionStart ?? 0,
                    el.selectionEnd ?? 0,
                    navDir,
                    e.shiftKey,
                    el.selectionDirection ?? "none",
                  );
                  if (step) {
                    e.preventDefault();
                    composerLastCaretRef.current = step.direction === "backward" ? step.start : step.end;
                    el.setSelectionRange(step.start, step.end, step.direction);
                    return;
                  }
                }
                if (
                  (e.key === "Backspace" || e.key === "Delete") &&
                  liveAttachmentTokens.size > 0 &&
                  e.currentTarget.selectionStart === e.currentTarget.selectionEnd
                ) {
                  const caret = e.currentTarget.selectionStart ?? 0;
                  const adj = findAdjacentAttachmentToken(
                    e.currentTarget.value,
                    caret,
                    e.key === "Backspace" ? "backward" : "forward",
                    liveAttachmentTokens,
                  );
                  if (adj) {
                    e.preventDefault();
                    const owner = attachmentsRef.current.find((a) => a.placeholder === adj.token);
                    if (owner) {
                      removeAttachment(owner.id);
                    } else {
                      const before = e.currentTarget.value.slice(0, adj.start);
                      const after = e.currentTarget.value.slice(adj.end);
                      const nextInput = `${before}${after}`.replace(/[ \t]{2,}/g, " ");
                      const slash = leadingSlashRef.current;
                      const nextPos = Math.min(adj.start, nextInput.length);
                      prevComposerInputRef.current = nextInput;
                      composerLastCaretRef.current = nextPos;
                      composer.applyValue(nextInput, nextPos, true);
                      setText(slash ? `${slash.rawToken} ${nextInput}` : nextInput);
                    }
                    return;
                  }
                }
                composer.textareaProps.onKeyDown(e);
              }}
              placeholder={
                leadingSlash
                  ? /^\/btw$/i.test(leadingSlash.command.name)
                    ? "输入旁路问题（只读上下文，不打断当前运行）…"
                    : COMPOSER_SLASH_CHIP_PLACEHOLDER
                  : isTurnBusy
                    ? "发送消息（运行中将自动排队 · /btw 旁路提问）"
                    : awaitingInput
                      ? "直接输入回复或指令（Enter 立即送入终端）"
                      : agent.isShell
                        ? "输入终端命令按 Enter 执行…"
                        : `发给 ${clip(agentTitle(agent), 16)}（/ 命令 · 可拖入或粘贴文件）`
              }
              onPaste={(e) => {
                // Pasting into the textarea is never an active IME composition; self-heal any stuck flag
                // (e.g. from macOS voice dictation tools) so text syncs immediately and tokens insert inline.
                composer.cancelStaleComposition();
                const el = e.currentTarget;
                const insertRange: ChatPasteInsertRange = {
                  start: el.selectionStart ?? el.value.length,
                  end: el.selectionEnd ?? el.value.length,
                  snapshotValue: el.value,
                  hadFocus: document.activeElement === el,
                };
                const files = extractClipboardDataFiles(e.clipboardData);
                if (files.length) {
                  e.preventDefault();
                  void handleFiles(files, insertRange);
                  return;
                }
                const pasteStartAgentKey = activeAgentKeyRef.current;
                tryHandleNativeClipboardPaste({
                  clipboardData: e.clipboardData,
                  preventDefault: () => e.preventDefault(),
                  agentDeviceId: agent.deviceId,
                  existingAttachments: attachmentsRef.current,
                  maxFiles: PUT_LIMITS.files,
                  insertRange,
                  resolveLocalHostId: () => Promise.resolve(localHostIdStore.get()).then((id) => id ?? ensureLocalHostDeviceId()),
                  stageAttachments: (added, range) => stageAttachmentsAtCursor(added, range),
                  handleFiles,
                  onFallbackText: insertClipboardFallbackText,
                  onNotice: toast,
                  isStale: () => !mountedRef.current || activeAgentKeyRef.current !== pasteStartAgentKey || !visibleRef.current,
                });
              }}
              />
              {hasAttMirror && visible && activeMode === "chat" ? (
                <ComposerAttBackdrop
                  backdropRef={attBackdropRef}
                  textareaRef={composer.textareaRef}
                  value={composerInputValue}
                  tokens={liveAttachmentTokens}
                  visible={hasAttMirror}
                  drifted={mirrorDrifted}
                  onDriftChange={setMirrorDrifted}
                />
              ) : null}
            </div>
          </div>
          <div
            className={`composer-foot${isTurnBusy && !isBtwDraft && !agent.isShell && !activeSub && (composer.hasText || attachments.length > 0) ? " has-steer" : ""}`}
          >
            <div className="composer-tools">
              <button
                type="button"
                className="composer-tool-btn"
                aria-label="添加文件或图片"
                title="添加文件或图片"
                onClick={() => void openAttachmentPicker()}
              >
                <Paperclip size={16} />
              </button>
              {!agent.isShell && (agent.source === "hc" || agent.source === "herdr") ? (
                <>
                  <div className="composer-model-combo" data-testid="composer-model-combo">
                    <PocketTooltip label={effectiveModel || `切换模型 · ${shortcutText("openModelPicker")}`}>
                      <button
                        ref={modelBtnRef}
                        type="button"
                        disabled={switchingModel}
                        aria-busy={switchingModel || undefined}
                        aria-haspopup="listbox"
                        aria-expanded={modelMenuMode === "model"}
                        className={`composer-model-btn has-hint${modelMenuMode === "model" ? " open" : ""}${switchingModel ? " is-switching" : ""}`}
                        aria-label={effectiveModel || "切换模型"}
                        onClick={() => {
                          if (switchingModel) return;
                          invalidateModelCatalogCache(agent.key); readCoalescer.clearMethod(agent.deviceId, "agent.models");
                          setSlashDismissedFor(text);
                          setModelMenuOmpTab("session");
                          setModelMenuMode((v) => (v === "model" ? null : "model"));
                        }}
                      >
                        {switchingModel ? <RefreshCw size={12} className="spin" aria-hidden="true" /> : <ModelBrandIcon model={effectiveModel} provider={agent.harness} size={13} />}
                        <span className="composer-model-label truncate mono">
                          {switchingModel ? "切换中…" : (() => {
                            const raw = (effectiveModel || "").trim();
                            if (!raw) return "切换模型";
                            const leaf = raw.split("/").pop() || raw;
                            return leaf.replace(/^gpt-/i, "").replace(/^gemini-/i, "").replace(/^claude-/i, "").replace(/-xhigh$|-high$|-low$|-medium$|-minimal$|-persistent$/i, "");
                          })()}
                        </span>
                        {effectiveThinkingLevels.length === 0 ? <ChevronDown size={11} /> : null}
                        {focused ? <SpatialHint shortcut="openModelPicker" corner="top" /> : null}
                      </button>
                    </PocketTooltip>
                    {effectiveThinkingLevels.length > 0 ? (() => {
                      const displayThinking = modelMeta.currentThinking;
                      const normThinking = (displayThinking || "").toLowerCase();
                      const isPersistent = normThinking === "persistent";
                      const isElevated = normThinking === "high" || normThinking === "xhigh" || normThinking === "max" || normThinking === "ultra";
                      return (
                        <button
                          ref={effortBtnRef}
                          type="button"
                          disabled={switchingModel}
                          aria-busy={switchingModel || undefined}
                          aria-haspopup="listbox"
                          aria-expanded={modelMenuMode === "thinking"}
                          className={`composer-model-btn composer-effort-btn has-hint${modelMenuMode === "thinking" ? " open" : ""}${isPersistent ? " is-persistent" : isElevated ? " is-elevated" : ""}${switchingModel ? " is-switching" : ""}`}
                          title={displayThinking ? `思考等级：${formatEffortLabel(displayThinking)}（点击切换 · ${shortcutText("openThinkingPicker")}）` : `切换思考等级（${shortcutText("openThinkingPicker")}）`}
                          onClick={() => {
                            if (switchingModel) return;
                            invalidateModelCatalogCache(agent.key); readCoalescer.clearMethod(agent.deviceId, "agent.models");
                            setSlashDismissedFor(text);
                            setModelMenuMode((v) => (v === "thinking" ? null : "thinking"));
                          }}
                        >
                          <span className="composer-effort-label truncate">{displayThinking ? formatEffortLabel(displayThinking, true) : "思考"}</span>
                          <ChevronDown size={10.5} />
                          {focused ? <SpatialHint shortcut="openThinkingPicker" corner="top" /> : null}
                        </button>
                      );
                    })() : null}
                  </div>
                  {modelSwitchBadge ? (
                    <span
                      className={`composer-switch-status-badge${modelSwitchBadge.status === "rejected" || modelSwitchBadge.status === "failed" || modelSwitchBadge.status === "fallback" ? " is-error" : ""}`}
                      data-testid="composer-model-switch-badge"
                      data-switch-status={modelSwitchBadge.status}
                      role="status"
                    >
                      {modelSwitchBadge.label}
                    </span>
                  ) : null}
                  {!activeSub ? (
                    <button
                      type="button"
                      className={`composer-auto-resume-btn${autoResumeEnabled ? " is-on" : ""}`}
                      data-testid="composer-auto-resume-btn"
                      aria-pressed={autoResumeEnabled}
                      title={
                        autoResumeEnabled
                          ? "自动续跑已开启：遇到 429/5xx/断流等临时错误时自动退避续跑（最多 3 次）"
                          : "点击开启自动续跑：遇到 429/5xx/断流等临时错误中断后自动继续执行"
                      }
                      onClick={() => {
                        const next = !autoResumeEnabled;
                        setAgentAutoResumeEnabled(agent.key, next);
                        if (!next) cancelPendingAutoResume();
                        toast(next ? "已开启自动续跑（临时错误自动恢复）" : "已关闭自动续跑");
                      }}
                    >
                      <svg
                        className="composer-auto-resume-ic"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M9.5 2.2 4.8 8.4h3.5L6.8 13.8l5.1-6.5H8.4L9.5 2.2Z" />
                        <circle cx="13" cy="12.6" r="1.4" fill="currentColor" stroke="none" opacity={autoResumeEnabled ? "1" : "0.45"} />
                      </svg>
                      <span className="composer-auto-resume-full">自动续跑</span>
                      <span className="composer-auto-resume-short" aria-hidden="true">续跑</span>
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
            {!agent.isShell && !activeSub ? (() => {
              const ctxPct = composerTelemetry.usedPct;
              const hasRing = ctxPct !== null;
              const ringPct = hasRing ? Math.max(0, Math.min(100, ctxPct)) : 0;
              const ctxColor =
                hasRing && ringPct >= 85 ? "#f43f5e" : hasRing && ringPct >= 65 ? "#f59e0b" : "var(--primary)";
              const r = 5.0;
              const circ = 2 * Math.PI * r;
              const offset = circ * (1 - ringPct / 100);
              const ctxLabel = hasRing
                ? ringPct >= 10
                  ? `${Math.round(ringPct)}%`
                  : fmtPctClean(ringPct)
                : composerTelemetry.contextTokens > 0
                  ? fmtCompactTokens(composerTelemetry.contextTokens)
                  : "CTX";
              const cachePct = composerTelemetry.cacheHitPct;

              const titleBits: string[] = [];
              if (hasRing) {
                const tokStr =
                  composerTelemetry.contextLimit > 0
                    ? ` (${fmtCompactTokens(composerTelemetry.contextTokens)} / ${composerTelemetry.contextLimitInferred ? "~" : ""}${fmtCompactTokens(composerTelemetry.contextLimit)})`
                    : "";
                titleBits.push(`上下文占用 ${fmtPctClean(ringPct)}${tokStr}`);
              } else if (composerTelemetry.contextTokens > 0) {
                titleBits.push(`上下文已用 ${fmtCompactTokens(composerTelemetry.contextTokens)} tok`);
              } else {
                titleBits.push("查看上下文窗口与模型额度");
              }
              if (cachePct !== null) titleBits.push(`缓存命中 ${fmtPctClean(cachePct)}`);
              titleBits.push(`点击展开上下文详情（${shortcutText("openUsageCard")}）`);
              const titleText = titleBits.join(" · ");

              return (
                <div className="composer-telemetry-group">
                  <button
                    type="button"
                    className={`composer-hud-pill has-hint mono${usageOpen ? " open" : ""}`}
                    aria-expanded={usageOpen}
                    aria-label={titleText}
                    title={titleText}
                    onClick={() => {
                      if (usageOpen) closeUsageView();
                      else openUsageView();
                    }}
                  >
                    {focused ? <SpatialHint shortcut="openUsageCard" corner="top" /> : null}
                    <span className="composer-hud-ctx">
                      <svg className="composer-ctx-ring" width="13" height="13" viewBox="0 0 13 13" aria-hidden="true">
                        <circle cx="6.5" cy="6.5" r={r} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.75" />
                        {hasRing ? (
                          <circle
                            cx="6.5"
                            cy="6.5"
                            r={r}
                            fill="none"
                            stroke={ctxColor}
                            strokeWidth="1.75"
                            strokeLinecap="round"
                            strokeDasharray={circ}
                            strokeDashoffset={offset}
                          />
                        ) : null}
                      </svg>
                      <span className="composer-hud-pct">{ctxLabel}</span>
                    </span>
                    {cachePct !== null ? (
                      <>
                        <span className="composer-hud-sep" aria-hidden="true" />
                        <span className="composer-hud-cache">
                          <Zap size={10.5} className="composer-hud-cache-ic" />
                          <span className="composer-hud-cache-track" aria-hidden="true">
                            <span
                              className="composer-hud-cache-fill"
                              style={{ width: `${Math.max(8, Math.min(100, cachePct))}%` }}
                            />
                          </span>
                          <span>{`${Math.round(cachePct)}%`}</span>
                        </span>
                      </>
                    ) : null}
                  </button>
                </div>
              );
            })() : null}
            <div className="composer-actions">
              {isTurnBusy && !isBtwDraft && !agent.isShell && !activeSub ? (
                composer.hasText || attachments.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="composer-steer-pill"
                      title="打断当前轮并立即插入发送"
                      onClick={() => interruptComposer()}
                    >
                      <span>打断</span>
                      <span className="composer-steer-full">发送</span>
                    </button>
                    <PocketButton
                      size="sm"
                      className="composer-send"
                      aria-label="发送（运行中将自动排队）"
                      title="发送或加入排队 (Enter)"
                      onClick={() => submitComposer()}
                    >
                      <Send size={14} />
                    </PocketButton>
                    <button
                      type="button"
                      className="composer-stop-btn has-hint"
                      aria-label="中断当前轮"
                      title={`中断当前轮（${shortcutText("interruptAgent")}）`}
                      onClick={interruptTurn}
                    >
                      <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                        <rect x="2" y="2" width="8" height="8" rx="1.5" />
                      </svg>
                      {focused ? <SpatialHint shortcut="interruptAgent" corner="center" /> : null}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="composer-stop-btn has-hint"
                    aria-label="中断当前轮"
                    title={`中断当前轮（${shortcutText("interruptAgent")}）`}
                    onClick={interruptTurn}
                  >
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                      <rect x="2" y="2" width="8" height="8" rx="1.5" />
                    </svg>
                    {focused ? <SpatialHint shortcut="interruptAgent" corner="center" /> : null}
                  </button>
                )
              ) : (
                <PocketButton
                  size="sm"
                  className="composer-send"
                  aria-label={isBtwDraft ? "发送旁路提问" : isTurnBusy ? "发送（运行中将自动排队）" : "发送"}
                  title={isBtwDraft ? "旁路提问，不打断当前轮 (Enter)" : isTurnBusy ? "发送或加入排队 (Enter)" : "发送 (Enter)"}
                  disabled={isBtwDraft ? !/^\/btw\s+\S/i.test(readComposerFullText().trim()) : !composer.hasText && attachments.length === 0}
                  onClick={() => submitComposer()}
                >
                  <Send size={14} />
                </PocketButton>
              )}
            </div>
          </div>
        </div>
        </div>
      )}
      </div>
      ) : null}

      <ModelSwitchDropdown
        open={modelMenuMode !== null}
        mode={modelMenuMode ?? "model"}
        onOpenChange={(v) => {
          if (!v) setModelMenuMode(null);
        }}
        agent={agent}
        anchorRef={modelMenuMode === "thinking" ? effortBtnRef : modelBtnRef}
        fallbackAnchorRef={composerCardRef}
        currentModelHint={effectiveModel}
        currentThinkingHint={modelMeta.currentThinking}
        hasReasoningEvents={hasReasoningEvents}
        initialOmpTab={modelMenuOmpTab}
        onSelectModel={applyModelSwitch}
        onSelectThinking={applyThinkingSwitch}
        onSelectRoleModel={(slot, id) => void applyRoleModelSwitch(slot, id)}
        onLoaded={onModelsLoaded}
      />

      {usageOpen && visible ? (
        <AgentUsageCard
          agent={agent}
          report={usageReport}
          telemetry={composerTelemetry}
          loading={usageLoading}
          error={usageError}
          anchorRef={
            activeMode === "chat"
              ? !usageAnchorEl && !usageAnchorRect
                ? composerShellRef
                : undefined
              : panelRef
          }
          anchorEl={usageAnchorEl}
          anchorRect={usageAnchorRect}
          onRefresh={() => openUsageView({ anchorEl: usageAnchorEl, anchorRect: usageAnchorRect })}
          onClose={closeUsageView}
          onRunInTerminal={() => {
            closeUsageView();
            if (agent.status === "working") enqueuePrompt(agent, "/usage", []);
            else void sendPromptNow(agent, "/usage", []);
          }}
        />
      ) : null}

      <PocketModal
        open={killConfirmOpen}
        onOpenChange={setKillConfirmOpen}
        title="关闭终端"
        subtitle="关闭后将终止该终端内正在运行的进程，未保存的进度会丢失。"
        width={400}
      >
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setKillConfirmOpen(false)}>取消</PocketButton>
          <PocketButton
            variant="danger"
            onClick={() => {
              setKillConfirmOpen(false);
              void rpcCall(agent.deviceId, "terminal.kill", { agent: agent.key })
                .then(() => onBack?.())
                .catch((e) => toast((e as Error).message, true));
            }}
          >
            关闭并结束
          </PocketButton>
        </div>
      </PocketModal>

      {portalHost ? (
        <SessionPortalPiP
          agent={agent}
          visible={visible && !portalOrigin}
          mode={activeMode}
          {...({ excludeAiBrowser: true } as object)}
          onExpandPortal={(pid) => {
            setActivePortalId(pid);
            setPortalOrigin("pip");
          }}
        />
      ) : null}

      <PortalViewerModal
        open={portalOrigin !== null}
        fromPip={portalOrigin === "pip"}
        onOpenChange={(open) => { if (!open) setPortalOrigin(null); }}
        hostId={agent.deviceId}
        agent={agent}
        activePortalId={activePortalId}
        onSelectPortalId={setActivePortalId}
      />

      <RewindModal
        open={rewindOpen}
        onOpenChange={setRewindOpen}
        agent={agent}
        agyVersion={agyVersion}
        turns={rewindTurns}
        initialTarget={rewindTarget}
        initialQuery={rewindInitialQuery}
        isTurnBusy={isTurnBusy}
        onSwitchToTerminal={() => selectMode("term")}
        onRewindComplete={(res) => {
          if (res.mode === "context_reset_replay") {
            performCleanSessionReset({
              agentKey: agent.key,
              command: res.command || "/clear",
              boundaryTs: res.boundaryTs || Date.now(),
              nextSessionKey: null,
              notice: "已回退上下文",
              program,
            });
          }
          if (res.restoredText) {
            const currentDraft = readComposerFullText();
            const merged = restoreComposerDraftWithRewind(currentDraft, res.restoredText);
            composer.applyValue(merged, merged.length, true);
            setText(merged);
            requestAnimationFrame(() => {
              const ta = composer.textareaRef.current;
              if (ta) {
                ta.focus({ preventScroll: true });
                ta.setSelectionRange(merged.length, merged.length);
              }
            });
          }
        }}
      />
    </div>
  );
});

export function AgentsView({
  mobileLayout,
  selectedKey,
  onSelectAgent,
  onOpenWorkbench,
}: {
  mobileLayout: boolean;
  selectedKey: string | null;
  onSelectAgent: (key: string | null) => void;
  /** Opens the agent's working folder in the workbench. */
  onOpenWorkbench?: (agentKey: string) => void;
}) {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const link = liveStore.use((s) => s.link);
  const showShells = settingsStore.use((s) => s.showShells);
  const hostFilterSaved = settingsStore.use((s) => s.hostFilter);
  const foldedGroups = settingsStore.use((s) => s.foldedGroups);
  const dark = settingsStore.use((s) => s.theme) === "dark";

  const [statusFilter, setStatusFilter] = useState<AgentStatus | null>(null);
  const [spaceFilter, setSpaceFilter] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  const hosts = useMemo(() => {
    const list = Object.values(devices).filter((d) => d.kind === "host");
    for (const id of Object.keys(agentsMap)) {
      if (!devices[id]) {
        list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
      }
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [devices, agentsMap]);

  const hostFilter = hostFilterSaved && hosts.some((h) => h.id === hostFilterSaved) ? hostFilterSaved : null;
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);
  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);

  const onHost = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const spaces = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of onHost) {
      const sp = agentSpace(a);
      if (sp) m.set(sp, (m.get(sp) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [onHost]);

  const activeSpace = spaceFilter && spaces.some(([s]) => s === spaceFilter) ? spaceFilter : null;
  const inScope = useMemo(() => onHost.filter((a) => !activeSpace || agentSpace(a) === activeSpace), [onHost, activeSpace]);

  const counts = useMemo(() => {
    const c: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
    for (const a of inScope) {
      if (!isOnline(a)) continue;
      const status = promptStatus(a);
      const effective = status !== "blocked" && hasWorkingSubagents(a) ? "working" : status;
      c[effective]++;
    }
    return c;
  }, [inScope, isOnline]);

  const q = query.trim().toLowerCase();
  const sections = useMemo(() => {
    const by: Record<GroupKey, Agent[]> = { blocked: [], working: [], done: [], idle: [], offline: [] };
    for (const a of inScope) {
      if (q && ![spacedTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) {
        continue;
      }
      by[listGroup(a, devices)].push(a);
    }
    return GROUPS.filter((g) => by[g.key].length && (!statusFilter || g.key === statusFilter)).map((g) => {
      const folded = !q && !statusFilter && foldedGroups.includes(g.key);
      return { key: g.key, title: g.title, count: by[g.key].length, folded, data: folded ? [] : by[g.key].sort(byRecent) };
    });
  }, [devices, foldedGroups, inScope, q, statusFilter]);

  const toggleGroup = (k: GroupKey) => {
    updateSettings({
      foldedGroups: foldedGroups.includes(k) ? foldedGroups.filter((x) => x !== k) : [...foldedGroups, k],
    });
  };

  // "按空间": computer, then space, the way the phone app groups them (mobile R25).
  const [groupMode, setGroupModeState] = useState<GroupMode>(() => {
    const raw = readPref<unknown>(GROUP_MODE_KEY, "space");
    return raw === "space" || raw === "status" ? raw : "space";
  });
  const setGroupMode = (m: GroupMode) => {
    setGroupModeState(m);
    writePref(GROUP_MODE_KEY, m);
  };
  const [foldedSpaces, setFoldedSpaces] = useState<string[]>(() => {
    const raw = readPref<unknown>(FOLDED_SPACES_KEY, []);
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  });
  const toggleSpace = (id: string) => {
    const next = foldedSpaces.includes(id) ? foldedSpaces.filter((x) => x !== id) : [...foldedSpaces, id];
    setFoldedSpaces(next);
    writePref(FOLDED_SPACES_KEY, next);
  };
  const groupOf = useCallback((a: Agent): GroupKey => listGroup(a, devices), [devices]);
  const spaceGroups = useMemo(() => {
    const byDevice = new Map<string, Map<string, Agent[]>>();
    for (const a of inScope) {
      if (q && ![spacedTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) continue;
      if (statusFilter && groupOf(a) !== statusFilter) continue;
      let perSpace = byDevice.get(a.deviceId);
      if (!perSpace) {
        perSpace = new Map<string, Agent[]>();
        byDevice.set(a.deviceId, perSpace);
      }
      const sp = agentSpace(a) ?? "";
      let bucket = perSpace.get(sp);
      if (!bucket) {
        bucket = [];
        perSpace.set(sp, bucket);
      }
      bucket.push(a);
    }
    const out = [...byDevice.entries()].map(([deviceId, perSpace]) => {
      const groups = [...perSpace.entries()].map(([space, list]) => {
        list.sort((x, y) => STATUS_RANK[groupOf(x)] - STATUS_RANK[groupOf(y)] || byRecent(x, y));
        const tally = { blocked: 0, working: 0, done: 0 };
        let latest = -Infinity;
        for (const a of list) {
          const g = groupOf(a);
          if (g === "blocked" || g === "working" || g === "done") tally[g]++;
          const ts = a.statusSince ?? a.updatedAt;
          if (ts > latest) latest = ts;
        }
        const id = `${deviceId}\u0000${space}`;
        return { id, space, list, tally, latest, folded: !q && !statusFilter && foldedSpaces.includes(id) };
      });
      groups.sort((x, y) => y.tally.blocked - x.tally.blocked || y.latest - x.latest);
      const device = devices[deviceId];
      return {
        deviceId,
        name: device?.name ?? deviceId,
        online: device?.online ?? false,
        count: groups.reduce((n, g) => n + g.list.length, 0),
        blocked: groups.reduce((n, g) => n + g.tally.blocked, 0),
        groups,
      };
    });
    return out.sort((x, y) => Number(y.online) - Number(x.online) || y.blocked - x.blocked || x.name.localeCompare(y.name));
  }, [devices, foldedSpaces, groupOf, inScope, q, statusFilter]);

  const [createTarget, setCreateTarget] = useState<{ host: string | null; space: string | null }>({ host: null, space: null });
  const openCreate = (host: string | null, space: string | null) => {
    setCreateTarget({ host, space });
    setCreateOpen(true);
  };
  const [menu, setMenu] = useState<QuickMenuState | null>(null);
  const [detailTab, setDetailTab] = useState<{ key: string; tab: "chat" | "term" } | null>(null);
  const [fabCompact, setFabCompact] = useState(false);
  const lastScrollRef = useRef(0);

  const openAgentAt = (key: string, tab: "chat" | "term") => {
    setDetailTab({ key, tab });
    onSelectAgent(key);
  };

  const selectedAgent = useMemo(() => all.find((a) => a.key === selectedKey) ?? null, [all, selectedKey]);
  const onlyOfflineHosts = hosts.length > 0 && (hostFilter ? !hosts.find((h) => h.id === hostFilter)?.online : hosts.every((h) => !h.online));
  const listEmpty = groupMode === "space" ? spaceGroups.length === 0 : sections.length === 0;

  const headline = link === "online" && onlyOfflineHosts && !inScope.length
    ? "电脑离线，暂时看不到 agent"
    : counts.blocked
    ? `有 ${counts.blocked} 个 agent 在等你`
    : counts.working
      ? `${counts.working} 个 agent 正在忙`
      : counts.done
        ? "大家都忙完啦"
        : "大家都歇着呢";

  const initialTab = detailTab && detailTab.key === selectedAgent?.key ? detailTab.tab : "chat";

  if (mobileLayout && selectedAgent) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
        <AgentDetailPanel
          key={selectedAgent.key}
          agent={selectedAgent}
          initialTab={initialTab}
          onBack={() => {
            setDetailTab(null);
            onSelectAgent(null);
          }}
          onOpenWorkbench={onOpenWorkbench}
          mobile
        />
      </div>
    );
  }

  const quickActions = menu ? (
    <AgentQuickMenu
      state={menu}
      onClose={() => setMenu(null)}
      onOpen={(tab) => openAgentAt(menu.agent.key, tab)}
      onNewHere={() => openCreate(menu.agent.deviceId, agentSpace(menu.agent) ?? null)}
      onCopyPath={() => {
        const path = menu.agent.cwd;
        if (!path) return;
        void copyToClipboard(path).then((ok) => toast(ok ? "文件夹路径已复制" : "复制失败", !ok));
      }}
    />
  ) : null;

  const rowFor = (agent: Agent, showSpace: boolean) => {
    const offline = !isOnline(agent);
    const sub = [
      showSpace ? agentSpace(agent) : null,
      // 按空间 already shows the computer as a header.
      groupMode === "status" ? devices[agent.deviceId]?.name : null,
      agent.turn ? `第 ${agent.turn} 轮` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <AgentRow
        key={agent.key}
        agent={agent}
        offline={offline}
        selected={selectedKey === agent.key}
        dark={dark}
        sub={sub || agent.cwd || agent.harness}
        onOpen={() => openAgentAt(agent.key, "chat")}
        onMenu={(x, y, sheet) => setMenu({ agent, x, y, sheet: sheet || mobileLayout })}
      />
    );
  };

  const listPane = (
    <div className="stack" style={{ gap: 12 }}>
      <div className="between">
        <div className="row" style={{ minWidth: 0 }}>
          <PocketIconButton tooltip="筛选电脑与空间" onClick={() => setDrawerOpen(true)}>
            <Menu size={17} />
          </PocketIconButton>
          <div style={{ minWidth: 0 }}>
            <h2 className="cute-font" style={{ margin: 0, fontSize: fs(22) }}>{greeting()}</h2>
            <div className="faint truncate" title={headline}>{headline}</div>
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <PocketIconButton tooltip="搜索" active={searching} onClick={() => setSearching((v) => !v)}>
            <Search size={16} />
          </PocketIconButton>
          <PocketIconButton tooltip={showShells ? "隐藏普通终端" : "显示普通终端"} active={showShells} onClick={() => updateSettings({ showShells: !showShells })}>
            <Terminal size={16} />
          </PocketIconButton>
          {!mobileLayout ? (
            <PocketIconButton tooltip="新建 Agent" onClick={() => openCreate(hostFilter, activeSpace)}>
              <Plus size={17} />
            </PocketIconButton>
          ) : listEmpty ? null : (
            <XiaoyangOrb mood={counts.blocked ? "waiting" : counts.working ? "working" : "hello"} size={44} />
          )}
        </div>
      </div>

      {/* Stat Cards */}
      <div className="stat-grid">
        {(
          [
            { key: "blocked", label: "需要你", tone: "blush" },
            { key: "working", label: "工作中", tone: "pink" },
            { key: "done", label: "已完成", tone: "mint" },
          ] as const
        ).map((item) => {
          const active = statusFilter === item.key;
          return (
            <button
              key={item.key}
              className={`stat-tile ${item.tone}${active ? " active" : ""}`}
              onClick={() => setStatusFilter(active ? null : item.key)}
            >
              <span style={{ fontSize: fs(12.5), fontWeight: 800 }}>{item.label}</span>
              <span className="stat-tile-num num">{counts[item.key]}</span>
            </button>
          );
        })}
      </div>

      <div className="segmented group-toggle" role="tablist" aria-label="分组方式">
        <button role="tab" aria-selected={groupMode === "space"} className={groupMode === "space" ? "active" : ""} onClick={() => setGroupMode("space")}>
          按空间
        </button>
        <button role="tab" aria-selected={groupMode === "status"} className={groupMode === "status" ? "active" : ""} onClick={() => setGroupMode("status")}>
          按状态
        </button>
      </div>

      {/* Filter Tags */}
      {hostFilter || activeSpace ? (
        <div className="row wrap" style={{ gap: 6 }}>
          {hostFilter ? (
            <PocketButton size="sm" variant="soft" onClick={() => updateSettings({ hostFilter: null })}>
              <Laptop size={13} />
              <span>{hosts.find((h) => h.id === hostFilter)?.name ?? hostFilter}</span>
              <X size={13} />
            </PocketButton>
          ) : null}
          {activeSpace ? (
            <PocketButton size="sm" variant="soft" onClick={() => setSpaceFilter(null)}>
              <span>空间：{activeSpace}</span>
              <X size={13} />
            </PocketButton>
          ) : null}
        </div>
      ) : null}

      {searching ? (
        <PocketInput
          autoFocus
          placeholder="搜标题、项目、目录…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}

      {/* List */}
      {listEmpty ? (
        <EmptyState
          mood="sleepy"
          title={
            link !== "online"
              ? "还在连服务器"
              : hosts.length === 0
                ? "还没有电脑加入"
                : onlyOfflineHosts
                  ? hostFilter || hosts.length === 1
                    ? `${hosts.find((h) => h.id === (hostFilter ?? hosts[0]!.id))?.name ?? "这台电脑"}离线了`
                    : "电脑都离线了"
                  : q || statusFilter || activeSpace
                    ? "没有符合条件的 agent"
                    : "还没有 agent"
          }
          body={
            link !== "online"
              ? "连上以后，各台电脑上的 agent 会出现在这里。"
              : hosts.length === 0
                ? "在电脑上运行 atma up，再到“设备”页扫码或配对。"
                : onlyOfflineHosts
                  ? "确认那台电脑开着、atma 后台在运行；它重新上线后，agent 会自动出现在这里。"
                  : q || statusFilter || activeSpace
                    ? "换个筛选条件试试。"
                    : "点“新建”在某台电脑上开一个 agent。"
          }
          action={
            <PocketButton size="sm" variant="soft" onClick={() => pingRelay()}>
              <RefreshCw size={13} />
              <span>刷新状态</span>
            </PocketButton>
          }
        />
      ) : groupMode === "space" ? (
        <div className="stack" style={{ gap: 12 }}>
          {spaceGroups.map((dev) => (
            <div key={dev.deviceId} className="stack" style={{ gap: 8 }}>
              {spaceGroups.length > 1 ? (
                <div className="computer-head">
                  <Laptop size={15} />
                  <span className="truncate">{dev.name}</span>
                  <span className={`status-pip${dev.online ? " ok" : ""}`} aria-label={dev.online ? "在线" : "离线"} />
                  <span className="faint num">{dev.count}</span>
                </div>
              ) : null}
              {dev.groups.map((g) => {
                const label = g.space || "未分空间";
                return (
                  <div key={g.id} className="stack" style={{ gap: 6 }}>
                    <div className="space-head">
                      <button className="space-head-main" aria-expanded={!g.folded} onClick={() => !q && !statusFilter && toggleSpace(g.id)}>
                        <SpaceTileIcon
                          spaceKey={`${dev.deviceId}\u0000${label}`}
                          name={label}
                          blocked={g.tally.blocked > 0}
                          size="md"
                        />
                        <span className="space-name truncate">{label}</span>
                        <span className="faint num">{g.list.length}</span>
                        <span className="space-dots" aria-label={`需要你 ${g.tally.blocked}，工作中 ${g.tally.working}，已完成 ${g.tally.done}`}>
                          {g.tally.blocked ? <span className="space-dot blocked num">{g.tally.blocked}</span> : null}
                          {g.tally.working ? <span className="space-dot working num">{g.tally.working}</span> : null}
                          {g.tally.done ? <span className="space-dot done num">{g.tally.done}</span> : null}
                        </span>
                        <span className="grow" />
                        {!q && !statusFilter ? g.folded ? <ChevronRight size={16} /> : <ChevronDown size={16} /> : null}
                      </button>
                      {g.space && dev.online ? (
                        <PocketIconButton size="sm" className="space-add" tooltip={`在空间 ${g.space} 新建 agent`} onClick={() => openCreate(dev.deviceId, g.space)}>
                          <Plus size={14} />
                        </PocketIconButton>
                      ) : null}
                    </div>
                    {g.folded ? null : g.list.map((agent) => rowFor(agent, false))}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          {sections.map((sec) => (
            <div key={sec.key} className="stack" style={{ gap: 6 }}>
              <button
                className="between"
                style={{ border: 0, background: "transparent", padding: "4px 4px", cursor: "pointer", color: "var(--muted)" }}
                onClick={() => !q && !statusFilter && toggleGroup(sec.key)}
              >
                <span style={{ fontWeight: 800, fontSize: fs(13) }}>
                  {sec.title} <span className="faint num">{sec.count}</span>
                </span>
                {!q && !statusFilter ? (sec.folded ? <ChevronRight size={16} /> : <ChevronDown size={16} />) : null}
              </button>
              {sec.data.map((agent) => rowFor(agent, true))}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    // A flex column, so the narrow list's .mobile-scroll (flex: 1) gets a height and actually scrolls.
    <div style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}>
      {mobileLayout ? (
        <div
          className="mobile-scroll has-fab"
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop;
            const delta = top - lastScrollRef.current;
            if (Math.abs(delta) > 6) {
              setFabCompact(delta > 0 && top > 24);
              lastScrollRef.current = top;
            }
          }}
        >
          {listPane}
          <button
            className={`fab-new${fabCompact ? " compact" : ""}`}
            aria-label="新建 Agent"
            onClick={() => openCreate(hostFilter, activeSpace)}
          >
            <Plus size={20} />
            <span className="fab-new-label">新建</span>
          </button>
        </div>
      ) : (
        <div className="agents-split">
          <div className="agents-col">{listPane}</div>
          <div className="detail-pane">
            {selectedAgent ? (
              <AgentDetailPanel key={selectedAgent.key} agent={selectedAgent} initialTab={initialTab} onOpenWorkbench={onOpenWorkbench} />
            ) : listEmpty ? (
              <div className="detail-hint faint">agent 出现后，点左侧任意一个在这里查看对话和终端。</div>
            ) : (
              <EmptyState mood="hello" title="选一个 Agent" body="点左侧任意 agent，在这里查看实时对话、终端输出、子 agent，或者发消息与图片。" />
            )}
          </div>
        </div>
      )}
      {quickActions}

      {/* Filter Drawer Modal */}
      <PocketModal open={drawerOpen} onOpenChange={setDrawerOpen} title="按电脑或空间筛选" width={400}>
        <div className="stack">
          <div>
            <div className="faint" style={{ marginBottom: 6 }}>电脑</div>
            <div className="stack" style={{ gap: 6 }}>
              <PocketButton
                size="sm"
                variant={!hostFilter ? "primary" : "ghost"}
                onClick={() => {
                  updateSettings({ hostFilter: null });
                  setDrawerOpen(false);
                }}
              >
                全部电脑 ({all.length})
              </PocketButton>
              {hosts.map((h) => (
                <PocketButton
                  key={h.id}
                  size="sm"
                  variant={hostFilter === h.id ? "primary" : "ghost"}
                  onClick={() => {
                    updateSettings({ hostFilter: h.id });
                    setDrawerOpen(false);
                  }}
                >
                  {h.name} {!h.online ? "(离线)" : ""}
                </PocketButton>
              ))}
            </div>
          </div>

          {spaces.length > 0 ? (
            <div>
              <div className="faint" style={{ marginBottom: 6 }}>工作空间</div>
              <div className="row wrap" style={{ gap: 6 }}>
                <PocketButton
                  size="sm"
                  variant={!activeSpace ? "soft" : "ghost"}
                  onClick={() => {
                    setSpaceFilter(null);
                    setDrawerOpen(false);
                  }}
                >
                  全部空间
                </PocketButton>
                {spaces.map(([name, cnt]) => (
                  <PocketButton
                    key={name}
                    size="sm"
                    variant={activeSpace === name ? "primary" : "ghost"}
                    onClick={() => {
                      setSpaceFilter(name);
                      setDrawerOpen(false);
                    }}
                  >
                    {name} ({cnt})
                  </PocketButton>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </PocketModal>

      <CreateAgentModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        hosts={hosts}
        defaultHost={createTarget.host ?? hostFilter}
        defaultSpace={createTarget.space ?? activeSpace}
        onCreated={(info) => {
          if (info.spaceName) setSpaceFilter(info.spaceName);
          setDetailTab({ key: info.agentKey, tab: "term" });
          onSelectAgent(info.agentKey);
          toast(info.launcher === "shell" ? "已创建并打开终端" : "已创建并打开 Agent");
        }}
      />
    </div>
  );
}

export interface CreatedAgentInfo {
  agentKey: string;
  terminalId?: string;
  hostId: string;
  spaceId?: string;
  tabId?: string;
  spaceName?: string;
  folder?: string;
  launcher: string;
}

const LAST_LAUNCHER_KEY = "hp-last-create-launcher";

function folderBasename(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
}

function suggestUniqueSpaceName(baseName: string, spaces: SpaceInfo[]): string {
  const clean = baseName.trim() || "workspace";
  const taken = new Set(spaces.map((s) => s.name.toLowerCase()));
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let i = 2; i < 50; i += 1) {
    const cand = `${clean}-${i}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return clean;
}

export function CreateAgentModal({
  open,
  onOpenChange,
  hosts,
  defaultHost,
  defaultSpace,
  preferNewSpace = false,
  onCreated,
  onOpenExistingSpace,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  hosts: Device[];
  defaultHost: string | null;
  defaultSpace: string | null;
  preferNewSpace?: boolean;
  onCreated: (info: CreatedAgentInfo) => void;
  onOpenExistingSpace?: (hostId: string, space: SpaceInfo) => void;
}) {
  const toast = useToast();
  const folderIme = useImeKeyGuard();
  const spaceNameIme = useImeKeyGuard();
  const taskIme = useImeKeyGuard();
  const localHostId = useLocalHostDeviceId();
  const onlineHosts = hosts.filter((h) => h.online);
  const [hostId, setHostId] = useState(defaultHost || onlineHosts[0]?.id || "");
  const [hostPickerOpen, setHostPickerOpen] = useState(false);
  const isLocalHost = native.available() && Boolean(localHostId) && hostId === localHostId;
  const [spaces, setSpaces] = useState<SpaceInfo[]>([]);
  const [launchers, setLaunchers] = useState<LaunchOption[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [spaceId, setSpaceId] = useState("");
  const [spaceName, setSpaceName] = useState(defaultSpace || "");
  const [spaceNameTouched, setSpaceNameTouched] = useState(Boolean(defaultSpace));
  const [launcher, setLauncher] = useState("");
  const [folder, setFolder] = useState("");
  const [folderTouched, setFolderTouched] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [useWorktree, setUseWorktree] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState("");
  const [branchTouched, setBranchTouched] = useState(false);
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [spaceState, setSpaceState] = useState<{ loading: boolean; error: string | null; canCreate: boolean; reason?: string }>({
    loading: false,
    error: null,
    canCreate: true,
  });

  useEffect(() => {
    if (!open) return;
    const h = defaultHost || onlineHosts[0]?.id || hosts[0]?.id || "";
    setHostId(h);
    setHostPickerOpen(!preferNewSpace && !defaultHost && onlineHosts.length > 1);
    setSpaceName(defaultSpace || "");
    setSpaceNameTouched(Boolean(defaultSpace));
    setUseWorktree(false);
    setWorktreeBranch("");
    setBranchTouched(false);
    setTask("");
    setFolderTouched(false);
    setBrowseOpen(false);
  }, [open, defaultHost, defaultSpace, preferNewSpace]);

  useEffect(() => {
    if (!open || !hostId) return;
    let cancelled = false;
    setSpaces([]);
    setLaunchers([]);
    setFolders([]);
    setLauncher("");
    setSpaceId("");
    setFolder("");
    setFolderTouched(false);
    setBrowseOpen(false);
    setSpaceState({ loading: true, error: null, canCreate: true });
    void rpcCall(hostId, "spaces.list", {})
      .then((res) => {
        if (cancelled) return;
        const sortedLaunchers = [...res.launchers].sort((a, b) => Number(b.id === "shell") - Number(a.id === "shell"));
        setSpaces(res.spaces);
        setLaunchers(sortedLaunchers);
        setFolders(res.folders);
        let savedLauncher = "";
        try {
          savedLauncher = localStorage.getItem(LAST_LAUNCHER_KEY) || "";
        } catch {
          savedLauncher = "";
        }
        const preferredLauncher =
          (savedLauncher && sortedLaunchers.some((l) => l.id === savedLauncher) ? savedLauncher : "") ||
          sortedLaunchers.find((l) => l.id === "shell")?.id ||
          sortedLaunchers[0]?.id ||
          "";
        setLauncher(preferredLauncher);
        const matched = defaultSpace ? res.spaces.find((s) => s.name === defaultSpace) : undefined;
        if (preferNewSpace && !defaultSpace) {
          setSpaceId("");
          setFolder("");
        } else {
          const initialSpace = matched ?? res.spaces[0];
          setSpaceId(initialSpace?.id ?? "");
          setFolder(initialSpace?.folder || res.folders[0] || "");
        }
        setSpaceState({ loading: false, error: null, canCreate: res.canCreate !== false, reason: res.reason });
      })
      .catch((e: Error) => {
        if (cancelled) return;
        setSpaceState({ loading: false, error: e.message || "无法联系这台电脑", canCreate: false });
      });
    return () => {
      cancelled = true;
    };
  }, [open, hostId, defaultSpace, preferNewSpace]);

  const applyChosenFolder = (nextFolder: string, markTouched = true, loadedSpaces = spaces) => {
    setFolder(nextFolder);
    if (markTouched) setFolderTouched(true);
    const norm = normalizeFolderKey(nextFolder);
    const baseName = folderBasename(nextFolder);
    if (!norm) return;
    if (preferNewSpace && !defaultSpace) {
      // Dedicated "New Space" flow: never hijack into an existing space on folder click.
      setSpaceId("");
      if (!spaceNameTouched && baseName) {
        const nextName = suggestUniqueSpaceName(baseName, loadedSpaces);
        setSpaceName(nextName);
        if (!branchTouched) {
          const slug = nextName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "work";
          setWorktreeBranch(`feat/${slug}`);
        }
      }
      return;
    }
    const matched = loadedSpaces.find((s) => s.folder && normalizeFolderKey(s.folder) === norm);
    if (matched) {
      setSpaceId(matched.id);
    } else {
      setSpaceId("");
      if (!spaceNameTouched && baseName) setSpaceName(baseName);
    }
  };

  const pickSystemFolder = async () => {
    try {
      const picked = await native.pickFolder(folder.trim() || undefined);
      if (picked) applyChosenFolder(picked);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const matchedSpaceObj = spaceId ? spaces.find((s) => s.id === spaceId) : undefined;
  const folderMatchesSpace = useMemo(() => {
    const norm = normalizeFolderKey(folder);
    if (!norm) return undefined;
    return spaces.find((s) => s.folder && normalizeFolderKey(s.folder) === norm);
  }, [folder, spaces]);

  // Combine recent folders + space folders into clean, searchable project items.
  const projectRows = useMemo(() => {
    const seen = new Set<string>();
    const rows: Array<{ path: string; name: string; existing?: SpaceInfo }> = [];
    for (const raw of [...folders, ...spaces.map((s) => s.folder).filter((x): x is string => Boolean(x))]) {
      const clean = raw.trim();
      const norm = normalizeFolderKey(clean);
      if (!clean || !norm || seen.has(norm)) continue;
      seen.add(norm);
      const existing = spaces.find((s) => s.folder && normalizeFolderKey(s.folder) === norm);
      rows.push({ path: clean, name: folderBasename(clean) || clean, existing });
    }
    const q = folder.trim().toLowerCase();
    // Only filter when the query isn't already an exact selected path so the list stays scannable after picking.
    const isExactPicked = rows.some((r) => normalizeFolderKey(r.path) === normalizeFolderKey(folder));
    if (!q || isExactPicked) return rows.slice(0, 8);
    return rows.filter((r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)).slice(0, 8);
  }, [folders, spaces, folder]);

  const submit = async (overrideFolder?: string) => {
    if (!hostId || !launcher || busy) return;
    const effectiveFolder = (overrideFolder ?? folder).trim();
    if (useWorktree && !spaceId && !effectiveFolder) {
      toast("创建独立 Git Worktree 需要先选择仓库目录", true);
      return;
    }
    setBusy(true);
    try {
      const cleanFolder = effectiveFolder;
      const folderBase = folderBasename(cleanFolder);
      const resolvedSpaceName = matchedSpaceObj?.name || spaceName.trim() || folderBase || "workspace";
      try {
        localStorage.setItem(LAST_LAUNCHER_KEY, launcher);
      } catch {
        // ignore storage restrictions
      }
      const trimmedTask = launcher !== "shell" && task.trim() ? task.trim() : undefined;
      const directArgv = resolveLocalDirectLauncherArgv({
        launcher,
        isLocalDesktop: isLocalHost,
        useWorktree: !spaceId && useWorktree && Boolean(worktreeBranch.trim()),
        hasTask: Boolean(trimmedTask),
      });
      if (directArgv !== null && spaceId) {
        try {
          const localTabId = `tb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
          const targetDir = cleanFolder || matchedSpaceObj?.folder || undefined;
          if (directArgv.length > 0 && targetDir) {
            await Promise.race([
              rpcCall(hostId, "workspace.preTrust", { folder: targetDir, launcher }).catch(() => undefined),
              new Promise<void>((r) => window.setTimeout(r, 320)),
            ]);
          }
          const created = await native.localTermCreateShell({
            cwd: targetDir,
            cols: 120,
            rows: 36,
            spaceName: resolvedSpaceName || undefined,
            spaceId,
            tabId: localTabId,
            ...(directArgv.length > 0 ? { argv: directArgv } : {}),
          });
          onOpenChange(false);
          setTask("");
          onCreated({
            agentKey: `${hostId}/hc:${created.terminal}`,
            terminalId: created.terminal,
            hostId,
            spaceId,
            tabId: localTabId,
            spaceName: resolvedSpaceName,
            folder: created.cwd || targetDir,
            launcher,
          });
          return;
        } catch {
          // Fall through seamlessly to hostd `agent.create` RPC (e.g. if launcher binary needs shell PATH resolution).
        }
      }
      const res = await rpcCall(hostId, "agent.create", {
        space: spaceId || undefined,
        spaceName: spaceId ? undefined : resolvedSpaceName,
        folder: cleanFolder || undefined,
        launcher,
        task: trimmedTask,
        ...(!spaceId && useWorktree && worktreeBranch.trim() ? { worktreeBranch: worktreeBranch.trim() } : {}),
      }, 30_000);
      if (!res || typeof res.agent !== "string" || !res.agent.trim()) {
        throw new Error("创建失败：服务端未返回有效实例标识");
      }
      onOpenChange(false);
      setTask("");
      onCreated({
        agentKey: res.agent,
        terminalId: res.terminal,
        hostId,
        spaceId: res.space || spaceId || undefined,
        tabId: res.tab || undefined,
        spaceName: resolvedSpaceName,
        folder: res.folder || cleanFolder || matchedSpaceObj?.folder || undefined,
        launcher,
      });
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const isCreatingSpace = preferNewSpace || !spaceId;
  const isShellLauncher = launcher === "shell";
  const selectedHost = hosts.find((h) => h.id === hostId);

  return (
    <>
      <PocketModal
        open={open}
        onOpenChange={onOpenChange}
        title={isCreatingSpace ? "新建空间" : "新建终端 / Agent"}
        subtitle={
          isCreatingSpace
            ? `${selectedHost ? `在 ${selectedHost.name} 上` : ""}选项目目录或直接命名创建，默认开启终端（双击项目行可直接创建）`
            : "选择工作目录并添加新标签到对应空间"
        }
        width={540}
        dataTour="create-agent-modal"
      >
        <div className="stack">
          {hosts.length > 0 && (hostPickerOpen || (!preferNewSpace && hosts.length > 1)) ? (
            <div>
              <div className="between" style={{ marginBottom: 4 }}>
                <span className="faint">目标电脑</span>
                {preferNewSpace && hosts.length > 1 ? (
                  <button type="button" className="v3-mini-btn" onClick={() => setHostPickerOpen(false)}>收起</button>
                ) : null}
              </div>
              <PocketSelect
                value={hostId}
                onValueChange={setHostId}
                options={hosts.map((h) => ({ value: h.id, label: h.online ? h.name : `${h.name} (离线)` }))}
              />
            </div>
          ) : hosts.length > 1 && selectedHost ? (
            <div className="between" style={{ padding: "2px 0" }}>
              <span className="row" style={{ gap: 6, fontSize: 12.5, color: "var(--muted)" }}>
                <Laptop size={13} />
                <span>电脑：<strong style={{ color: "var(--ink)" }}>{selectedHost.name}</strong></span>
              </span>
              <button type="button" className="v3-mini-btn" onClick={() => setHostPickerOpen(true)}>切换电脑</button>
            </div>
          ) : null}

          {spaceState.error ? (
            <div className="faint" style={{ color: "var(--blush-text)", fontSize: 12.5 }}>{spaceState.error}</div>
          ) : !spaceState.canCreate && spaceState.reason ? (
            <div className="faint" style={{ color: "var(--blush-text)", fontSize: 12.5 }}>{spaceState.reason}</div>
          ) : null}

          <div>
            <div className="between" style={{ marginBottom: 5, gap: 8 }}>
              <span className="faint" style={{ flexShrink: 0 }}>项目目录</span>
              {!isCreatingSpace && matchedSpaceObj ? (
                <span className="faint truncate" style={{ minWidth: 0, fontSize: 12, color: "var(--mint-text)" }}>
                  将在「{matchedSpaceObj.name}」新建 Tab
                </span>
              ) : isCreatingSpace && folderMatchesSpace && onOpenExistingSpace ? (
                <span className="row" style={{ gap: 6, fontSize: 12, color: "var(--muted)" }}>
                  <span>已有「{folderMatchesSpace.name}」</span>
                  <button
                    type="button"
                    className="v3-mini-btn"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenExistingSpace(hostId, folderMatchesSpace);
                    }}
                  >
                    直接进入
                  </button>
                </span>
              ) : null}
            </div>
            <div className="row" style={{ gap: 6, alignItems: "center" }}>
              <PocketInput
                autoFocus
                mono
                style={{ flex: 1, minWidth: 0 }}
                placeholder="筛选最近项目，或输入路径 ~/work/project…"
                value={folder}
                onChange={(e) => applyChosenFolder(e.target.value)}
                {...folderIme.compositionProps}
                onKeyDown={(e) => {
                  if (folderIme.isBlocked(e)) return;
                  if (e.key === "Enter" && (folder.trim() || spaceName.trim())) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              {isLocalHost ? (
                <>
                  <PocketButton size="sm" variant="soft" onClick={() => void pickSystemFolder()}>
                    <FolderOpen size={14} /> 选择目录…
                  </PocketButton>
                  <button
                    type="button"
                    className="side-icon-btn"
                    title="在弹窗内浏览目录"
                    aria-label="在弹窗内浏览目录"
                    onClick={() => setBrowseOpen(true)}
                  >
                    <FolderTree size={14} />
                  </button>
                </>
              ) : (
                <PocketButton size="sm" variant="soft" onClick={() => setBrowseOpen(true)}>
                  <FolderTree size={14} /> 浏览目录…
                </PocketButton>
              )}
            </div>

            {projectRows.length > 0 ? (
              <div
                style={{
                  marginTop: 8,
                  display: "grid",
                  gap: 4,
                  maxHeight: 164,
                  overflowY: "auto",
                }}
              >
                {projectRows.map((row) => {
                  const selected = normalizeFolderKey(folder) === normalizeFolderKey(row.path);
                  return (
                    <div
                      key={row.path}
                      role="button"
                      tabIndex={0}
                      onClick={() => applyChosenFolder(row.path)}
                      onDoubleClick={() => {
                        applyChosenFolder(row.path);
                        void submit(row.path);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          applyChosenFolder(row.path);
                          void submit(row.path);
                        }
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "6px 10px",
                        borderRadius: "var(--r-md)",
                        border: `1px solid ${selected ? "var(--line-pink)" : "var(--divider)"}`,
                        background: selected ? "var(--accent-soft)" : "var(--surface)",
                        cursor: "pointer",
                      }}
                    >
                      {row.existing ? <FolderGit2 size={14} style={{ color: "var(--accent-text)", flexShrink: 0 }} /> : <Folder size={14} style={{ color: "var(--muted)", flexShrink: 0 }} />}
                      <span style={{ fontWeight: 700, fontSize: 13, color: selected ? "var(--accent-text)" : "var(--ink)", flexShrink: 0 }}>
                        {row.name}
                      </span>
                      <span className="mono truncate" style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: "var(--faint)" }}>
                        {row.path}
                      </span>
                      {row.existing ? (
                        <PocketBadge tone="lav">
                          {row.existing.name}
                        </PocketBadge>
                      ) : null}
                      {selected ? <ArrowRight size={13} style={{ color: "var(--accent-text)", flexShrink: 0 }} /> : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>

          {!preferNewSpace && spaces.length > 0 ? (
            <div>
              <div className="faint" style={{ marginBottom: 4 }}>所属空间（同目录自动匹配，也可指定或新建）</div>
              <PocketSelect
                value={spaceId}
                onValueChange={(nextId) => {
                  setSpaceId(nextId);
                  if (!folderTouched) {
                    const sp = spaces.find((s) => s.id === nextId);
                    if (sp?.folder) setFolder(sp.folder);
                  }
                }}
                options={[{ value: "", label: "新建独立空间" }, ...spaces.map((s) => ({ value: s.id, label: s.folder ? `${s.name} (${s.folder})` : s.name }))]}
              />
            </div>
          ) : null}

          {!spaceId ? (
            <div className="stack" style={{ gap: 8 }}>
              <div className="row" style={{ gap: 10, alignItems: "flex-end" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="faint" style={{ marginBottom: 4 }}>空间名称</div>
                  <PocketInput
                    placeholder={folderBasename(folder) || "例如：backend（留空按目录命名）"}
                    value={spaceName}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSpaceName(val);
                      setSpaceNameTouched(true);
                      if (!branchTouched && val.trim()) {
                        const slug = val.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "work";
                        setWorktreeBranch(`feat/${slug}`);
                      }
                    }}
                    {...spaceNameIme.compositionProps}
                    onKeyDown={(e) => {
                      if (spaceNameIme.isBlocked(e)) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void submit();
                      }
                    }}
                  />
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    height: 38,
                    padding: "0 10px",
                    borderRadius: "var(--r-md)",
                    border: `1px solid ${useWorktree ? "var(--line-pink)" : "var(--divider)"}`,
                    background: useWorktree ? "var(--accent-soft)" : "var(--surface)",
                    flexShrink: 0,
                  }}
                >
                  <GitBranch size={13} style={{ color: useWorktree ? "var(--accent-text)" : "var(--muted)" }} />
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: useWorktree ? "var(--accent-text)" : "var(--ink)" }}>Git Worktree</span>
                  <PocketSwitch
                    label="创建独立 Git Worktree"
                    checked={useWorktree}
                    onCheckedChange={(checked) => {
                      setUseWorktree(checked);
                      if (checked && !worktreeBranch.trim()) {
                        const base = (spaceName.trim() || folderBasename(folder) || "work")
                          .toLowerCase()
                          .replace(/[^a-z0-9._-]+/g, "-")
                          .replace(/^-+|-+$/g, "") || "work";
                        setWorktreeBranch(`feat/${base}`);
                      }
                    }}
                  />
                </div>
              </div>
              {useWorktree ? (
                <div>
                  <div className="faint" style={{ marginBottom: 4 }}>隔离分支名（将自动在仓库旁创建独立 Worktree 工作区）</div>
                  <PocketInput
                    mono
                    placeholder="feat/new-space"
                    value={worktreeBranch}
                    onChange={(e) => {
                      setWorktreeBranch(e.target.value);
                      setBranchTouched(true);
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {launchers.length > 0 ? (
            <div>
              <div className="faint" style={{ marginBottom: 4 }}>默认打开</div>
              <div className="row wrap" style={{ gap: 6 }}>
                {launchers.map((l) => (
                  <PocketButton key={l.id} size="sm" variant={launcher === l.id ? "primary" : "ghost"} onClick={() => setLauncher(l.id)}>
                    {l.label}
                  </PocketButton>
                ))}
              </div>
            </div>
          ) : null}

          {!isShellLauncher ? (
            <div>
              <div className="faint" style={{ marginBottom: 4 }}>第一条任务（可选）</div>
              <PocketInput
                placeholder="要交给它做什么…"
                value={task}
                onChange={(e) => setTask(e.target.value)}
                {...taskIme.compositionProps}
                onKeyDown={(e) => {
                  if (taskIme.isBlocked(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
            </div>
          ) : null}

          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton variant="ghost" onClick={() => onOpenChange(false)}>取消</PocketButton>
            <PocketButton variant="primary" disabled={busy || spaceState.loading || !spaceState.canCreate || !hostId || !launcher} onClick={() => void submit()}>
              {busy
                ? "正在创建…"
                : !spaceId && useWorktree
                  ? "创建 Worktree 空间"
                  : !spaceId && isShellLauncher
                    ? "创建空间"
                    : isShellLauncher
                      ? "打开终端"
                      : "创建并启动 Agent"}
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      <FolderExplorerModal
        open={open && browseOpen}
        onOpenChange={setBrowseOpen}
        hostId={hostId}
        isLocalHost={isLocalHost}
        spaces={spaces}
        recentFolders={folders}
        initialPath={folder.trim() || undefined}
        onSelect={(picked) => applyChosenFolder(picked)}
      />
    </>
  );
}
