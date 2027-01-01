import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { subscribeSecondTick } from "../lib/energyClock";
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight, Bell, Brain, CalendarDays, CalendarPlus, Check, CheckCircle2,
  ChevronDown, ChevronRight, ChevronUp, Copy, Cpu, Flag, Hand,
  Image as ImageIcon, Moon, NotebookPen, PauseCircle, Phone, Plus, Settings, Sparkles, Upload, X,
} from "lucide-react";
import {
  COMMON_ACP_HARNESS_CATALOG, clampAcpModelEffort, clampThinkingLevel, formatAcpHarnessLabel, formatEffortLabel,
  formatUserModelDisplayName, getCommonAcpHarnessEntry, inferAgentModelAndThinking, mergeAcpHarnessModelChoices,
  normalizeAcpFallbacksOnPrimarySwitch, resolveAcpModelThinkingLevels, resolveHttpModelThinkingLevels,
  projectAssistantChat, sanitizeAssistantBusyLabel, stripRedundantChannelPrefix,
  type AcpHarnessInfoView, type Agent, type AssistantAcpConfig, type AssistantExecutionMode,
  type AssistantItem, type ModelRef, type Notice, type Reminder,
} from "@herdr-pocket/protocol";
import { AssistantUnifiedModelPopover } from "../components/AssistantUnifiedModelPopover";
import { EffortSliderControl } from "../components/ModelSwitchDropdown";
import { PocketBadge, PocketButton, PocketCard, PocketIconButton, fs, overlayStore, useToast } from "../components/PocketUI";
import { AssistantThinkingOrb, conversationPresence } from "../components/ConversationPresence";
import { CollabConversationRouter, type DirectTurn } from "../components/CollabBotDirectStage";
import { AssistantCompactPhone } from "../components/AssistantCompactPhone";
import { AssistantConversationRows, useDirectRetryPrefill } from "../components/AssistantConversationMarks";
import { useAssistantStageHandoff } from "../lib/assistantHandoffMotion";
import { CollabBotModelControls } from "../components/CollabBotModelControls";
import { collabImageSource } from "../components/collabBotClient";
import { CollabRosterButton } from "../components/CollabBotRoster";
import { PocketComposerArrival, PocketMotionScope, PocketTraceMotion } from "../components/PocketMotion";
import { AssistantAvatarChooser } from "../components/AssistantAvatarChooser";
import { AssistantMediaAttachments } from "../components/AssistantMediaAttachments";
import { ConnectorSetupCard } from "../components/ConnectorSetupCard";
import { AssistantPluginSetupCard, readPluginSetupCard } from "../components/AssistantPluginSetupCard";
import { AssistantInlineExtras, AssistantInlineProseNotice, AssistantOriginChip, formatOriginMicroIndicator, isInlineProseNotice } from "../components/AssistantInlineProseNotice";
import { timelineNotice } from "../lib/assistantInlineProse";
import { sanitizeAssistantBubbleText } from "../lib/assistantProseSanitizer";
import { isStopReceipt, STOP_RECEIPT_TEXT } from "../lib/assistantStopReceipt";
import { AssistantInlineProjectProxyReceipt } from "../components/AssistantProjectProxyCard";
import {
  AssistantRemindersModal,
  AssistantReplyErrorRecoveryBar,
  AssistantStartFooter,
  AssistantStartHeader,
  CallMiniBar,
  CallOverlay as BaseCallOverlay,
  useCallClock,
} from "../components/AssistantStart";
import { AssistantTeamHeaderButton } from "../components/BotActivityPanel";
import { ProjectOverviewStrip } from "../components/ProjectBotDrawer";
import {
  NEEDS_YOU_SOURCE_LABELS,
  botCollaborationStore,
  openBotActivityPanel,
} from "../lib/botCollaborationClient";
import { toAnchoredPopoverStyle, useAnchoredPopoverPosition } from "../lib/anchoredPopover";
import { resolveAssistantPinnedScrollTop } from "../lib/proxyCardState";
import { openBotDirectSideSurface } from "../lib/botLifecycle";
import {
  applyStartSuggestionDraft,
  formatCallDuration,
  formatCallMiniSub,
  formatCallOverlayStatus,
  getAssistantReplyErrorRecoveryCopy,
  resolveAssistantStageState,
  resolveCallStartedAt,
  shouldAnimateFirstSendTransition,
  type CallStateView,
  type StartNeedsYouHint,
} from "../lib/assistantStageState";
import { prefersReducedMotion } from "../lib/pipMotion";
import { projectBotStore } from "../lib/projectBotClient";
import { assistantAvatarStore, resolveAssistantDisplayName } from "../lib/assistantAvatarStore";
import { beginInstantProgrammaticScroll, clearProgrammaticScrollLatch, computeAssistantThreadSignature, consumeProgrammaticScrollEcho, createInitialScrollIntentSnapshot, evaluateAssistantScrollTransition, hasActiveUpwardUserIntent, isNearScrollBottom, isPointerInScrollbarTrack, selectLatestConversationContext, type ScrollIntentSnapshot } from "../lib/assistantScrollFocus";
import { firstReplyFrame } from "../../../../packages/protocol/src/public/conversation.ts";
import { resolveAssistantTurn } from "../lib/liveTurnPresentation";
import { buildAssistantActivityGroupRow, describeAssistantBusyStatus, formatLiveElapsedDuration, hasInterleavedThinkingTraceSteps, normalizeLiveFooterLabel, resolveIsAssistantTurnActive } from "../lib/assistantExecProgress";
import { resolveAssistantTraceRenderMode } from "../lib/assistantTraceSummary";
import { useCompactTraceStyle } from "../lib/compactTraceMode";
import { formatComposerClearanceCssValue } from "../lib/composerClearance";
import { CompactTraceViewport, TraceShimmerText } from "../components/CompactTraceViewport";
import { InlineImageStrip, type InlineDirectImageItem } from "../components/ChatTimeline";
import { DropRail } from "../components/DropRail";
import { VendorIcon } from "../components/MascotAndVendor";
import { ModelBrandIcon } from "../components/ModelBrandIcon";
import { copyToClipboard } from "../lib/bridge";
import { getActiveToken } from "../lib/relay";
import { normalizeReasoningText, splitStableMarkdownPrefix, useSmoothStreamText } from "../lib/smoothStream";
import {
  ASSISTANT_MAX_ATTACHMENTS, assistantAttachmentCacheStore, buildAssistantMultimodalSubmission,
  createAttachmentFromDroppedText, createAttachmentFromOsPath, createAttachmentFromWorkspaceDrag,
  evictAssistantAttachmentBlobUrl, getCachedAssistantAttachmentUrl, loadAssistantAttachmentBlobUrl,
  prepareAssistantBrowserFiles, revokeAttachmentPreviews, toDropRailStagedAttachments, validateAssistantUserText, type AssistantAttachment,
} from "../lib/assistantAttachments";
import { endWorkspaceDrag, hasPaneDrag, hasPanelDrag, hasSpaceDrag, hasTabDrag, hasWorkspaceDrag, readWorkspaceDrag } from "../lib/fileDrag";
import {
  captureComposerSelectionSnapshot, clipboardAttachmentsToFiles, extractClipboardDataFiles,
  isScopedPanePasteEligible, refreshComposerSelectionSnapshot, resolveDeferredInsertionSelection,
  shouldRestoreComposerFocus, tryHandleAssistantNativeClipboardPaste, type ComposerSelectionSnapshot,
} from "../lib/chatPasteBridge";
import { collectDroppedFilesSafe, filterTrustedOsDraggedItems, readOsDraggedPaths, snapshotDroppedDataTransfer } from "../lib/finderDrop";
import { resolveCleanHarnessDisplayLabel } from "../lib/modelLabelPolish";
import { native, type ClipboardAttachmentNative } from "../lib/native";
import {
  acquireAssistantWatch, acquireAssistantWatchPause, ackAssistantIncident, assistantActionError, assistantConfigStore,
  assistantMemoryStore, assistantStore, decideAssistantAction, deleteAssistantReminder, dismissFailedAssistantSend,
  fetchAcpHarnesses, fetchAcpModels, getAcpCatalogClearGen, getCachedAcpHarnesses,
  getCachedAcpModelsMap, loadAssistant, loadAssistantConfig, retryFailedAssistantSend, saveAssistantConfigWithRevRetry,
  sendToAssistant, stopAssistantTurn, subscribeAcpCatalogCache, useAcpModelsCacheVersion,
} from "../lib/assistant";
import { mergeAcpHarnessCatalog } from "../components/AcpHarnessGridPicker";
import { openFileTab, openSettingsFrame, openTasksTab } from "../shell/shellStore";
import { openAssistantPhoneSettings, type AssistantConfigDeepLink } from "../shell/assistantSettingsNav";
import { openAgentFileTarget, parseFileTarget } from "../lib/openFileTarget";
import {
  appendAgentDriverNotice, assistantDriverStore, resolveEffectiveDriverAgent,
  sendViaAgentDriver, setAssistantDriverMode, stopAgentDriverTurn,
} from "../lib/assistantDriver";
import { createTaskFromAssistantDurable, parseAssistantQuickTaskAction, taskBoardStore } from "../lib/taskBoardStore";
import { isZeroLlmQuickTaskInput } from "../lib/quickTaskCommand";
import { submitAssistantQuickTaskDurable } from "../lib/taskWritebackOutcome";
import { RichMarkdown } from "../lib/markdown";
import { dismissVoiceMessage, hangupVoiceCall, setVoiceMuted, startVoiceCall, voiceCallStore } from "../lib/voiceCall";
import { useComposerInput } from "../lib/composerKeys";
import { beginMainDraftSend, readMainDraftAttachments, restoreMainDraftOnFailure, useAssistantDraft, useMainDraftBoundary, useSyncMainDraftAttachments } from "../lib/assistantDraftSession";
import { isMockServer } from "../lib/mock";
import { allAgents, liveStore, settingsStore } from "../lib/store";
import "../styles/assistant-call.css";
import "../styles/assistant-memory.css";
import "../styles/compact-trace.css";

export {
  CallMiniBar,
  formatCallDuration,
  formatCallMiniSub,
  formatCallOverlayStatus,
  getAssistantReplyErrorRecoveryCopy,
  resolveCallStartedAt,
  type CallStateView,
};

export function CallOverlay(props: {
  onMinimize: () => void;
  callState?: CallStateView;
  duration?: string;
}) {
  return (
    <BaseCallOverlay
      {...props}
      onToggleMute={(nextMuted) => setVoiceMuted(nextMuted)}
      onHangup={() => hangupVoiceCall()}
    />
  );
}

/** Visual tone, pulse animation, and semantic icon for proactive wake/reminder notice pills. */
export function noticeBadgeVisual(n: Pick<Notice, "kind" | "verdict">): {
  tone: "pink" | "lav" | "mint" | "sky" | "blush" | "warn" | "neutral";
  pulse: boolean;
  icon: ReactElement;
} {
  const verdict = n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "done" ? "ok" : undefined);
  switch (verdict) {
    case "ok":
      return { tone: "mint", pulse: false, icon: <CheckCircle2 size={12} /> };
    case "running":
      return { tone: "sky", pulse: true, icon: <Sparkles size={12} /> };
    case "progress":
      return { tone: "pink", pulse: false, icon: <Flag size={12} /> };
    case "decide":
      return { tone: "warn", pulse: false, icon: <Hand size={12} /> };
    case "paused":
      return { tone: "lav", pulse: false, icon: <Moon size={12} /> };
    case "stopped":
      return { tone: "neutral", pulse: false, icon: <PauseCircle size={12} /> };
    case "failed":
      return { tone: "blush", pulse: false, icon: <AlertTriangle size={12} /> };
    default:
      return { tone: "lav", pulse: false, icon: <Bell size={12} /> };
  }
}

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const EMPTY_REMINDERS: Reminder[] = [];

interface AssistantViewProps {
  onOpenAgent: (key: string) => void;
  initialCallExpanded?: boolean;
  fullStage?: boolean; compactPhone?: boolean; phoneHeader?: boolean; parked?: boolean;
  blockedCount?: number;
  workingCount?: number;
  onOpenSources?: () => void;
  onOpenMemories?: () => void; onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void; onOpenTasks?: () => void; memoriesOpenMemo?: boolean;
  onOpenConfig?: (subPage?: AssistantConfigDeepLink) => void;
  onOpenOnboarding?: () => void;
  onToggleProfile?: () => void;
  profileOpen?: boolean;
}

function AssistantConversationBoundary(p: AssistantViewProps & { direct?: DirectTurn; parked?: boolean; openRoster: () => void }) {
  const b = useMainDraftBoundary(); return <AssistantConversation key={p.direct ? undefined : b} {...p} />;
}
export function AssistantView(props: AssistantViewProps) {
  return <CollabConversationRouter stage={props.fullStage} profileOpen={props.profileOpen} toggle={props.onToggleProfile} render={scope => <AssistantConversationBoundary {...props} {...scope} parked={Boolean(props.parked || scope.parked)} />} />;
}

function AssistantConversation({
  onOpenAgent, initialCallExpanded = true, fullStage = false, blockedCount = 0, workingCount = 0, onOpenSources,
  onOpenMemories, onOpenAdvancedMemories, onOpenTasks, memoriesOpenMemo, onOpenConfig, onOpenOnboarding, onToggleProfile, profileOpen, direct, parked, openRoster, compactPhone, phoneHeader,
}: AssistantViewProps & { direct?: DirectTurn; parked?: boolean; openRoster: () => void }) {
  const toast = useToast();
  const relayItems = assistantStore.use((s) => direct?.items ?? s.items);
  const relayBusy = assistantStore.use((s) => direct?.busy ?? s.busy);
  const rawBusyLabel = assistantStore.use((s) => direct ? direct.label : s.busyLabel);
  const busyLabel = useMemo(
    () => (rawBusyLabel ? describeAssistantBusyStatus(sanitizeAssistantBusyLabel(rawBusyLabel)) : null),
    [rawBusyLabel],
  );
  const resetSeq = assistantStore.use((s) => s.resetSeq);
  const ready = assistantStore.use((s) => direct ? true : s.ready);
  const voice = assistantStore.use((s) => !direct && s.voice);
  const loaded = assistantStore.use((s) => direct ? true : s.loaded);
  const assistantError = assistantStore.use((s) => direct ? null : s.error);
  const rawReminders = assistantStore.use((s) => s.reminders);
  const reminders = Array.isArray(rawReminders) ? rawReminders : EMPTY_REMINDERS;
  const needsYouSnapshot = botCollaborationStore.use((s) => s.needsYou);
  const projectBotCount = projectBotStore.use((s) => s.overview?.projects.length ?? 0);
  const openTasksCount = taskBoardStore.use((s) => s.tasks.filter((t) => t.status !== "done").length);
  const memorySummary = assistantStore.use((s) => s.memorySummary);
  const memoryNodeCount = assistantMemoryStore.use((s) =>
    s.stats ? s.stats.totalNodes : s.loaded ? s.nodes.length : null,
  );
  const memoryCount = memorySummary?.totalNodes ?? memoryNodeCount;
  const link = liveStore.use((s) => s.link);
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);
  const server = settingsStore.use((s) => s.server);
  const callStatus = voiceCallStore.use((s) => s.status);
  const callMuted = voiceCallStore.use((s) => s.muted);
  const callStartedAt = voiceCallStore.use((s) => (s as CallStateView).startedAt ?? null);
  const driverMode = assistantDriverStore.use((s) => direct ? "model" : s.mode);
  const driverAgentKey = assistantDriverStore.use((s) => s.agentKey);
  const driverMessages = assistantDriverStore.use((s) => s.messages);
  const driverBusy = assistantDriverStore.use((s) => s.busy);
  const rawAssistantCfg = assistantConfigStore.use((s) => s.config);
  const [optimisticPatch, setOptimisticPatch] = useState<{
    seq: number;
    executionMode?: AssistantExecutionMode;
    acp?: AssistantAcpConfig;
    models?: ModelRef[];
  } | null>(null);
  const engineSwitchSeqRef = useRef(0);
  const assistantCfg = useMemo(() => {
    if (!rawAssistantCfg || !optimisticPatch) return rawAssistantCfg;
    return {
      ...rawAssistantCfg,
      ...(optimisticPatch.executionMode ? { executionMode: optimisticPatch.executionMode } : {}),
      ...(optimisticPatch.acp ? { acp: optimisticPatch.acp } : {}),
      ...(optimisticPatch.models ? { models: optimisticPatch.models } : {}),
    };
  }, [optimisticPatch, rawAssistantCfg]);
  const [driverMenuMode, setDriverMenuMode] = useState<"model" | "thinking" | null>(null);
  const driverMenuOpen = driverMenuMode === "model";
  const effortMenuOpen = driverMenuMode === "thinking";
  const [acpHarnesses, setAcpHarnesses] = useState<AcpHarnessInfoView[]>(() => getCachedAcpHarnesses(rawAssistantCfg?.acp?.deviceId));
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const driverMenuRef = useRef<HTMLDivElement>(null);
  const driverTriggerRef = useRef<HTMLButtonElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  const popoverPortalRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (!assistantCfg && (link === "online" || isMockServer(server))) void loadAssistantConfig(); }, [assistantCfg, link, server]);

  const primaryModel = assistantCfg?.models?.[0] ?? null;
  const shouldProbeHarnesses = !direct && (driverMenuOpen || assistantCfg?.executionMode === "acp" || Boolean(assistantCfg && !primaryModel));

  const refreshAcpHarnesses = useCallback(async (force = false) => {
    if (!(link === "online" || isMockServer(server))) return;
    setScanningHarnesses(true);
    try {
      const res = await fetchAcpHarnesses(assistantCfg?.acp?.deviceId, force);
      if (res.harnesses.length > 0) setAcpHarnesses(res.harnesses);
    } catch { /* ignore transient offline host probe */ } finally { setScanningHarnesses(false); }
  }, [assistantCfg?.acp?.deviceId, link, server]);

  const acpScopeRef = useRef({ deviceId: rawAssistantCfg?.acp?.deviceId, clearGen: getAcpCatalogClearGen() });
  useEffect(() => {
    const deviceId = assistantCfg?.acp?.deviceId;
    const syncCached = () => {
      const clearGen = getAcpCatalogClearGen();
      const latest = getCachedAcpHarnesses(deviceId);
      const resetScope = acpScopeRef.current.deviceId !== deviceId || acpScopeRef.current.clearGen !== clearGen;
      if (resetScope) { acpScopeRef.current = { deviceId, clearGen }; setAcpHarnesses(latest); return; }
      if (latest.length > 0) setAcpHarnesses(latest);
    };
    syncCached();
    return subscribeAcpCatalogCache(syncCached);
  }, [assistantCfg?.acp?.deviceId]);

  useEffect(() => {
    if (!shouldProbeHarnesses || !(link === "online" || isMockServer(server))) return;
    let cancelled = false;
    setScanningHarnesses(true);
    void fetchAcpHarnesses(assistantCfg?.acp?.deviceId, false)
      .then((res) => { if (!cancelled && res.harnesses.length > 0) setAcpHarnesses(res.harnesses); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setScanningHarnesses(false); });
    return () => { cancelled = true; };
  }, [assistantCfg?.acp?.deviceId, link, server, shouldProbeHarnesses]);

  useLayoutEffect(() => { if (parked) setDriverMenuMode(null); }, [parked]);
  const activePopoverAnchorRef = driverMenuMode === "thinking" ? effortTriggerRef : driverTriggerRef;
  const popoverBox = useAnchoredPopoverPosition({
    mode: driverMenuMode,
    preferredWidth: driverMenuMode === "model" ? 476 : 268,
    anchorRef: activePopoverAnchorRef,
    containerRef: driverMenuRef,
    portalRef: popoverPortalRef,
    onClose: () => setDriverMenuMode(null),
    onOverlayChange: (delta) => overlayStore.set((p) => ({ open: Math.max(0, p.open + delta) })),
  });

  const primaryModelShort = useMemo(() => {
    const raw = primaryModel?.model || "";
    if (!raw) return "选择模型";
    return formatUserModelDisplayName(raw, { fallback: "选择模型" });
  }, [primaryModel]);

  const isAcpExecution = assistantCfg?.executionMode === "acp";
  const activeAcpHarness = assistantCfg?.acp?.harness || "claude";

  const activeAcpDisplayLabel = useMemo(() => {
    const live = acpHarnesses.find((h) => h.id === activeAcpHarness);
    return resolveCleanHarnessDisplayLabel({
      id: activeAcpHarness,
      label: live?.label,
      model: assistantCfg?.acp?.model,
      models: live?.models,
    });
  }, [acpHarnesses, activeAcpHarness, assistantCfg?.acp?.model]);

  const readyZeroStateHarnesses = useMemo(() => {
    void COMMON_ACP_HARNESS_CATALOG;
    return mergeAcpHarnessCatalog(acpHarnesses).filter((h) => h.available);
  }, [acpHarnesses]);

  const firstReadyZeroStateHarness = readyZeroStateHarnesses[0] ?? null;

  const effectiveThinkingTarget = useMemo(() => {
    if (driverMode === "agent") {
      return { kind: "none" as const, modelId: "", harnessId: "", protocol: undefined as string | undefined, supportsEffort: false };
    }
    if (isAcpExecution) {
      const liveModels = acpHarnesses.find((h) => h.id === activeAcpHarness)?.models ?? [];
      const seeded = mergeAcpHarnessModelChoices(activeAcpHarness, liveModels)[0]?.id || "";
      return {
        kind: "acp" as const,
        modelId: assistantCfg?.acp?.model?.trim() || seeded,
        harnessId: activeAcpHarness,
        protocol: undefined as string | undefined,
        supportsEffort: getCommonAcpHarnessEntry(activeAcpHarness)?.supportsEffort !== false,
      };
    }
    if (!primaryModel && firstReadyZeroStateHarness) {
      const liveModels = acpHarnesses.find((h) => h.id === firstReadyZeroStateHarness.id)?.models ?? [];
      const seeded = mergeAcpHarnessModelChoices(firstReadyZeroStateHarness.id, liveModels)[0]?.id || "";
      return {
        kind: "acp" as const,
        modelId: seeded,
        harnessId: firstReadyZeroStateHarness.id,
        protocol: undefined as string | undefined,
        supportsEffort: getCommonAcpHarnessEntry(firstReadyZeroStateHarness.id)?.supportsEffort !== false,
      };
    }
    if (primaryModel) {
      const providerInfo = assistantCfg?.providers?.find((p) => p.id === primaryModel.provider);
      return {
        kind: "http" as const,
        modelId: primaryModel.model,
        harnessId: primaryModel.provider,
        protocol: providerInfo?.protocol,
        supportsEffort: true,
      };
    }
    return { kind: "none" as const, modelId: "", harnessId: "", protocol: undefined as string | undefined, supportsEffort: false };
  }, [acpHarnesses, activeAcpHarness, assistantCfg?.acp?.model, assistantCfg?.providers, driverMode, firstReadyZeroStateHarness, isAcpExecution, primaryModel]);

  const acpModelsCacheVersion = useAcpModelsCacheVersion();

  useEffect(() => {
    if (direct || driverMode === "agent") return;
    if (effectiveThinkingTarget.kind !== "acp") return;
    const targetHarness = effectiveThinkingTarget.harnessId;
    if (!targetHarness) return;
    const liveHarness = acpHarnesses.find((h) => h.id === targetHarness);
    if (liveHarness?.models?.length) return;
    const cachedModels = getCachedAcpModelsMap(assistantCfg?.acp?.deviceId)[targetHarness];
    if (cachedModels && cachedModels.length > 0) return;
    void fetchAcpModels(targetHarness, assistantCfg?.acp?.deviceId, false).catch(() => {});
  }, [
    acpHarnesses,
    acpModelsCacheVersion,
    assistantCfg?.acp?.deviceId,
    driverMode,
    effectiveThinkingTarget.harnessId,
    effectiveThinkingTarget.kind,
  ]);

  const effectiveThinkingLevels = useMemo(() => {
    void acpModelsCacheVersion;
    if (driverMode === "agent" || effectiveThinkingTarget.kind === "none") return [];
    if (effectiveThinkingTarget.kind === "http") {
      const resolved = resolveHttpModelThinkingLevels({
        modelId: effectiveThinkingTarget.modelId,
        provider: effectiveThinkingTarget.harnessId,
        protocol: effectiveThinkingTarget.protocol,
      });
      return resolved.length >= 2 ? resolved : [];
    }
    const harnessId = effectiveThinkingTarget.harnessId;
    if (!harnessId) return [];
    const liveHarness = acpHarnesses.find((h) => h.id === harnessId);
    const cachedModels = getCachedAcpModelsMap(assistantCfg?.acp?.deviceId)[harnessId] ?? [];
    const liveModels = liveHarness?.models?.length ? liveHarness.models : cachedModels;
    const mergedChoices = mergeAcpHarnessModelChoices(harnessId, liveModels, effectiveThinkingTarget.modelId || undefined);
    const resolved = resolveAcpModelThinkingLevels({
      harnessId,
      modelId: effectiveThinkingTarget.modelId || undefined,
      models: mergedChoices,
      supportsEffort: liveHarness?.supportsEffort,
    });
    // Hide the clickable effort dropdown when a model has 0 levels or only 1 fixed level.
    return resolved.length >= 2 ? resolved : [];
  }, [acpHarnesses, acpModelsCacheVersion, assistantCfg?.acp?.deviceId, driverMode, effectiveThinkingTarget]);

  const effectiveCurrentThinking = useMemo(() => {
    if (effectiveThinkingLevels.length === 0) return "";
    if (effectiveThinkingTarget.kind === "http") {
      const rawHttpEffort = primaryModel?.effort?.trim();
      return rawHttpEffort ? (clampThinkingLevel(effectiveThinkingLevels, rawHttpEffort) || "") : "";
    }
    const rawEffort = assistantCfg?.acp?.effort?.trim();
    const inferred = !rawEffort && effectiveThinkingTarget.modelId
      ? inferAgentModelAndThinking(effectiveThinkingTarget.harnessId, effectiveThinkingTarget.modelId).currentThinking
      : undefined;
    const candidate = rawEffort || inferred;
    return candidate ? (clampThinkingLevel(effectiveThinkingLevels, candidate) || "") : "";
  }, [assistantCfg?.acp?.effort, effectiveThinkingLevels, effectiveThinkingTarget, primaryModel?.effort]);

  const switchToAcpHarness = useCallback(
    async (harnessId: string, modelId?: string, explicitEffort?: string) => {
      setAssistantDriverMode("model");
      setDriverMenuMode(null);
      const baseCfg = assistantCfg ?? assistantConfigStore.get().config;
      if (!baseCfg) return;
      const cleanModel = modelId?.trim() || undefined;
      const harnessChanged = harnessId !== baseCfg.acp?.harness;
      const liveHarness = acpHarnesses.find((h) => h.id === harnessId);
      const cachedModels = getCachedAcpModelsMap(baseCfg.acp?.deviceId)[harnessId] ?? [];
      const liveModels = liveHarness?.models?.length ? liveHarness.models : cachedModels;
      const mergedChoices = mergeAcpHarnessModelChoices(harnessId, liveModels, cleanModel);
      const nextLevels = resolveAcpModelThinkingLevels({
        harnessId,
        modelId: cleanModel,
        models: mergedChoices,
        supportsEffort: liveHarness?.supportsEffort,
      });
      const baseEffort =
        explicitEffort !== undefined
          ? explicitEffort
          : harnessChanged
            ? undefined
            : baseCfg.acp?.effort;
      const clampedEffort = clampAcpModelEffort(nextLevels, baseEffort, cleanModel);
      const preservedPermMode =
        baseCfg.acp?.permissionMode === "ask"
          ? "ask"
          : baseCfg.acp?.permissionMode === "full"
            ? "full"
            : "auto";
      const baseAutoFailover =
        typeof baseCfg.autoFailover === "boolean"
          ? baseCfg.autoFailover
          : baseCfg.acp?.fallbackToModel !== false;
      const optimisticFallbacks = normalizeAcpFallbacksOnPrimarySwitch({
        previousHarness: baseCfg.acp?.harness,
        previousModel: baseCfg.acp?.model,
        nextHarness: harnessId,
        nextModel: cleanModel,
        existingFallbacks: baseCfg.acp?.fallbacks,
        harnesses: acpHarnesses,
        autoFailover: baseAutoFailover,
      });
      const optimisticAcp: AssistantAcpConfig = {
        harness: harnessId,
        ...(cleanModel ? { model: cleanModel } : {}),
        deviceId: baseCfg.acp?.deviceId,
        ...(clampedEffort ? { effort: clampedEffort } : {}),
        fallbacks: optimisticFallbacks,
        fallbackToModel: baseAutoFailover,
        permissionMode: preservedPermMode,
      };
      const seq = ++engineSwitchSeqRef.current;
      setOptimisticPatch({ seq, executionMode: "acp", acp: optimisticAcp });
      try {
        await saveAssistantConfigWithRevRetry((latest) => {
          const latestAutoFailover =
            typeof latest.autoFailover === "boolean"
              ? latest.autoFailover
              : latest.acp?.fallbackToModel !== false;
          return {
            rev: latest.rev,
            executionMode: "acp",
            autoFailover: latestAutoFailover,
            acp: {
              harness: harnessId,
              // Explicit empty string guarantees cross-harness switches clear any stale model ID.
              model: cleanModel ?? "",
              deviceId: latest.acp?.deviceId,
              effort: clampedEffort ?? "",
              fallbacks: normalizeAcpFallbacksOnPrimarySwitch({
                previousHarness: latest.acp?.harness,
                previousModel: latest.acp?.model,
                nextHarness: harnessId,
                nextModel: cleanModel,
                existingFallbacks: latest.acp?.fallbacks,
                harnesses: acpHarnesses,
                autoFailover: latestAutoFailover,
              }),
              fallbackToModel: latestAutoFailover,
              permissionMode:
                latest.acp?.permissionMode === "ask"
                  ? "ask"
                  : latest.acp?.permissionMode === "full"
                    ? "full"
                    : "auto",
            },
          };
        });
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          const effortSuffix = clampedEffort ? ` · ${formatEffortLabel(clampedEffort, true)}` : "";
          toast(
            cleanModel
              ? `已切换至 ${formatUserModelDisplayName(cleanModel, { harnessId })}${effortSuffix}`
              : `已切换至 ${formatAcpHarnessLabel(harnessId)}${effortSuffix}`,
          );
        }
      } catch (e) {
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          toast(assistantActionError(e, "切换模型失败"), true);
        }
      }
    },
    [acpHarnesses, assistantCfg, toast],
  );

  const switchHttpModelEffort = useCallback(
    async (effort: string | undefined, targetRef?: ModelRef) => {
      setAssistantDriverMode("model");
      const baseCfg = assistantCfg ?? assistantConfigStore.get().config;
      if (!baseCfg) return;
      const currentModels = baseCfg.models ?? [];
      const ref = targetRef ?? currentModels[0];
      if (!ref) return;
      const cleanEffort = effort?.trim().toLowerCase() || undefined;
      const updateModelsList = (list: readonly ModelRef[]): ModelRef[] => {
        const idx = list.findIndex((m) => m.provider === ref.provider && m.model === ref.model);
        const existing = idx >= 0 ? list[idx]! : ref;
        const updated: ModelRef = {
          provider: existing.provider,
          model: existing.model,
          ...(cleanEffort ? { effort: cleanEffort } : {}),
        };
        if (idx < 0) return [updated, ...list];
        if (idx === 0) return [updated, ...list.slice(1)];
        return [updated, ...list.filter((_, i) => i !== idx)];
      };
      const nextModels = updateModelsList(currentModels);
      const seq = ++engineSwitchSeqRef.current;
      setOptimisticPatch({ seq, executionMode: "model", models: nextModels });
      try {
        await saveAssistantConfigWithRevRetry((latest) => ({
          rev: latest.rev,
          executionMode: "model",
          models: updateModelsList(latest.models ?? []),
        }));
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
        }
      } catch (e) {
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          toast(assistantActionError(e, "更新思考等级失败"), true);
        }
      }
    },
    [assistantCfg, toast],
  );

  const switchAcpEffort = useCallback(
    async (effort: string | undefined, opts?: { preserveExecutionMode?: boolean }) => {
      const baseCfg = assistantCfg ?? assistantConfigStore.get().config;
      if (!baseCfg) return;
      const targetHarness =
        baseCfg.acp?.harness || firstReadyZeroStateHarness?.id || "claude";
      const keepHttpMode =
        opts?.preserveExecutionMode && baseCfg.executionMode === "model" && Boolean(primaryModel);
      const nextMode: AssistantExecutionMode = keepHttpMode ? "model" : "acp";
      const optimisticAcp: AssistantAcpConfig = {
        harness: targetHarness,
        ...(baseCfg.acp?.model ? { model: baseCfg.acp.model } : {}),
        deviceId: baseCfg.acp?.deviceId,
        ...(effort ? { effort } : {}),
        fallbacks: baseCfg.acp?.fallbacks ?? [],
        fallbackToModel: baseCfg.acp?.fallbackToModel !== false,
        permissionMode:
          baseCfg.acp?.permissionMode === "ask"
            ? "ask"
            : baseCfg.acp?.permissionMode === "full"
              ? "full"
              : "auto",
      };
      const seq = ++engineSwitchSeqRef.current;
      setOptimisticPatch({ seq, executionMode: nextMode, acp: optimisticAcp });
      try {
        await saveAssistantConfigWithRevRetry((latest) => {
          // If a newer harness switch landed concurrently, do not overwrite the newer harness with stale targetHarness.
          const latestHarness = latest.acp?.harness || targetHarness;
          const harnessDrifted = Boolean(latest.acp?.harness && latest.acp.harness !== targetHarness);
          return {
            rev: latest.rev,
            executionMode: nextMode,
            acp: {
              harness: latestHarness,
              model: latest.acp?.model ?? "",
              deviceId: latest.acp?.deviceId,
              effort: harnessDrifted ? (latest.acp?.effort ?? "") : (effort || ""),
              fallbacks: latest.acp?.fallbacks ?? [],
              fallbackToModel: latest.acp?.fallbackToModel !== false,
              permissionMode:
                latest.acp?.permissionMode === "ask"
                  ? "ask"
                  : latest.acp?.permissionMode === "full"
                    ? "full"
                    : "auto",
            },
          };
        });
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
        }
      } catch (e) {
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          toast(assistantActionError(e, "更新思考等级失败"), true);
        }
      }
    },
    [assistantCfg, firstReadyZeroStateHarness?.id, primaryModel, toast],
  );

  const switchToHttpModel = useCallback(
    async (chosenRef?: ModelRef) => {
      setAssistantDriverMode("model");
      setDriverMenuMode(null);
      const baseCfg = assistantCfg ?? assistantConfigStore.get().config;
      if (!baseCfg) return;
      const currentModels = baseCfg.models ?? [];
      if (!chosenRef && currentModels.length === 0) {
        if (onOpenConfig) onOpenConfig("models");
        else openAssistantPhoneSettings("models");
        return;
      }
      const targetIdx = chosenRef
        ? currentModels.findIndex(
            (m) => m.provider === chosenRef.provider && m.model === chosenRef.model,
          )
        : 0;
      const chosen = targetIdx >= 0 ? currentModels[targetIdx] : chosenRef;
      const nextModels =
        chosen && targetIdx > 0
          ? [chosen, ...currentModels.filter((_, idx) => idx !== targetIdx)]
          : chosen && targetIdx < 0
            ? [chosen, ...currentModels]
            : currentModels;
      if (baseCfg.executionMode === "model" && targetIdx === 0) return;
      const seq = ++engineSwitchSeqRef.current;
      setOptimisticPatch({ seq, executionMode: "model", models: nextModels });
      try {
        await saveAssistantConfigWithRevRetry((latest) => {
          const latestModels = latest.models ?? [];
          const idx = chosenRef
            ? latestModels.findIndex(
                (m) => m.provider === chosenRef.provider && m.model === chosenRef.model,
              )
            : 0;
          const picked = idx >= 0 ? latestModels[idx] : chosenRef;
          const orderedModels =
            picked && idx > 0
              ? [picked, ...latestModels.filter((_, i) => i !== idx)]
              : picked && idx < 0
                ? [picked, ...latestModels]
                : latestModels;
          return {
            rev: latest.rev,
            executionMode: "model",
            ...(idx !== 0 ? { models: orderedModels } : {}),
          };
        });
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          toast(chosen ? `已切换至模型 ${chosen.model}` : "已切换至云端模型");
        }
      } catch (e) {
        if (engineSwitchSeqRef.current === seq) {
          setOptimisticPatch((cur) => (cur?.seq === seq ? null : cur));
          toast(assistantActionError(e, "切换模型失败"), true);
        }
      }
    },
    [assistantCfg, onOpenConfig, toast],
  );

  const onlineAgents = useMemo<Agent[]>(() => {
    const out: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (!a.isShell && !a.exitedToShell && devicesMap[a.deviceId]?.online !== false) {
          out.push(a);
        }
      }
    }
    return out;
  }, [agentsMap, devicesMap]);

  const { agent: effectiveDriverAgent, explicitBindingOffline } = useMemo(
    () => resolveEffectiveDriverAgent(driverAgentKey, onlineAgents),
    [driverAgentKey, onlineAgents],
  );

  const [text, setText] = useAssistantDraft(direct, resetSeq);
  const [attachments, setAttachments] = useState<AssistantAttachment[]>(() => (typeof direct !== "undefined" && direct ? (direct.initialAttachments ?? []) : typeof readMainDraftAttachments === "function" ? readMainDraftAttachments() : []));
  useEffect(() => { direct?.changeDraft(text); direct?.changeAttachments?.(attachments); }, [text, attachments]);
  useSyncMainDraftAttachments(direct, resetSeq, attachments, setAttachments);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [retryingLoad, setRetryingLoad] = useState(false);
  const [firstMsgEntering, setFirstMsgEntering] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [callExpanded, setCallExpanded] = useState(initialCallExpanded);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const paneRootRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const composerEditSeqRef = useRef(0);
  const composerSelectionEpochRef = useRef(0);
  const pendingFirstSendFlipTopRef = useRef<number | null>(null);
  const canSendStageRef = useRef(true);
  const isStartLayoutRef = useRef(false);
  const pendingSelectionRestoreRef = useRef<ComposerSelectionSnapshot | null>(null);
  const composerApiRef = useRef<ReturnType<typeof useComposerInput> | null>(null);
  const mountedRef = useRef(true);
  const attachmentsRef = useRef<AssistantAttachment[]>([]);
  attachmentsRef.current = attachments;

  useEffect(() => {
    mountedRef.current = true;
    const unbind = direct?.bindEditor?.(() => { setText(""); clearComposerRef.current(); setAttachments([]); });
    return () => { unbind?.(); mountedRef.current = false; if (direct) revokeAttachmentPreviews(attachmentsRef.current); };
  }, []);

  const applyPreservedComposerSelection = useCallback((snap: ComposerSelectionSnapshot | null) => {
    if (!snap) return;
    const api = composerApiRef.current;
    const el = api?.textareaRef.current ?? null;
    if (!el) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const allowFocus = shouldRestoreComposerFocus(el, active, snap.hadFocus);
    if (!allowFocus) return;
    if (active !== el) {
      el.focus({ preventScroll: true });
    }
    if (
      (typeof document === "undefined" || document.activeElement === el) &&
      el.value === snap.value &&
      composerSelectionEpochRef.current === snap.selectionEpoch
    ) {
      const len = el.value.length;
      const clampedStart = Math.max(0, Math.min(snap.start, len));
      const clampedEnd = Math.max(clampedStart, Math.min(snap.end, len));
      if (el.selectionStart !== clampedStart || el.selectionEnd !== clampedEnd) {
        el.setSelectionRange(clampedStart, clampedEnd, snap.direction);
      }
    }
    api?.syncSize();
  }, []);

  useLayoutEffect(() => {
    const snap = pendingSelectionRestoreRef.current;
    if (!snap) return;
    pendingSelectionRestoreRef.current = null;
    applyPreservedComposerSelection(snap);
    if (typeof requestAnimationFrame === "function") {
      const rafId = requestAnimationFrame(() => {
        applyPreservedComposerSelection(snap);
      });
      return () => cancelAnimationFrame(rafId);
    }
  }, [attachments, applyPreservedComposerSelection]);

  const addAttachments = useCallback(
    (incoming: AssistantAttachment[], focusSnap?: ComposerSelectionSnapshot | null) => {
      if (incoming.length === 0) return;
      const el = composerApiRef.current?.textareaRef.current ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const refreshedSnap = refreshComposerSelectionSnapshot(
        el,
        focusSnap ?? null,
        composerSelectionEpochRef.current,
        active,
      );
      composerEditSeqRef.current += 1;
      if (attachmentsRef.current.length < ASSISTANT_MAX_ATTACHMENTS) {
        pendingSelectionRestoreRef.current = refreshedSnap;
      }
      setAttachments((prev) => {
        const room = Math.max(0, ASSISTANT_MAX_ATTACHMENTS - prev.length);
        if (room === 0) {
          pendingSelectionRestoreRef.current = null;
          revokeAttachmentPreviews(incoming);
          toast(`单次最多附带 ${ASSISTANT_MAX_ATTACHMENTS} 个项目`, true);
          return prev;
        }
        const accepted = incoming.slice(0, room);
        const overflow = incoming.slice(room);
        if (overflow.length > 0) {
          revokeAttachmentPreviews(overflow);
          toast(`已加入前 ${accepted.length} 项（单次上限 ${ASSISTANT_MAX_ATTACHMENTS} 项）`);
        }
        return [...prev, ...accepted];
      });
    },
    [toast],
  );

  const removeAttachment = useCallback((id: string) => {
    const el = composerApiRef.current?.textareaRef.current ?? null;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const attStrip = el?.closest(".composer-card")?.querySelector(".asst-att-strip") ?? null;
    const snap = captureComposerSelectionSnapshot(
      el,
      active,
      composerSelectionEpochRef.current,
      attStrip,
    );
    pendingSelectionRestoreRef.current = snap?.hadFocus ? snap : null;
    composerEditSeqRef.current += 1;
    setAttachments((prev) => {
      const hit = prev.find((x) => x.id === id);
      if (hit) revokeAttachmentPreviews([hit]);
      return prev.filter((x) => x.id !== id);
    });
  }, []);

  const attachBrowserFiles = useCallback(
    async (files: File[], focusSnap?: ComposerSelectionSnapshot | null) => {
      if (files.length === 0) return;
      const el = composerApiRef.current?.textareaRef.current ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const initialSnap =
        focusSnap ??
        captureComposerSelectionSnapshot(el, active, composerSelectionEpochRef.current);
      const startServer = settingsStore.get().server;
      const startResetSeq = assistantStore.get().resetSeq;
      const { added, notice } = await prepareAssistantBrowserFiles(attachmentsRef.current, files);
      if (
        !mountedRef.current ||
        settingsStore.get().server !== startServer ||
        assistantStore.get().resetSeq !== startResetSeq
      ) {
        revokeAttachmentPreviews(added);
        return;
      }
      if (notice) toast(notice, added.length === 0);
      if (added.length > 0) addAttachments(added, initialSnap);
    },
    [addAttachments, toast],
  );

  const attachNativeClipboardItems = useCallback(
    async (
      items: readonly ClipboardAttachmentNative[],
      focusSnap?: ComposerSelectionSnapshot | null,
    ) => {
      if (items.length === 0) return;
      const startServer = settingsStore.get().server;
      const startResetSeq = assistantStore.get().resetSeq;
      const sliced = items.slice(0, ASSISTANT_MAX_ATTACHMENTS);
      const decodedEntries: Array<{ file: File; path?: string }> = [];
      const pathOnlyItems: ClipboardAttachmentNative[] = [];
      for (const item of sliced) {
        if (item.base64) {
          const decoded = clipboardAttachmentsToFiles([item]);
          if (decoded.length > 0) {
            decodedEntries.push({ file: decoded[0]!, ...(item.path ? { path: item.path } : {}) });
            continue;
          }
        }
        if (item.path) {
          pathOnlyItems.push(item);
        }
      }

      const built: AssistantAttachment[] = [];
      let notice: string | undefined;
      if (decodedEntries.length > 0) {
        const prepared = await prepareAssistantBrowserFiles(
          attachmentsRef.current,
          decodedEntries.map((entry) => entry.file),
        );
        notice = prepared.notice;
        const pathByFile = new Map<File, string>();
        for (const entry of decodedEntries) {
          if (entry.path) pathByFile.set(entry.file, entry.path);
        }
        for (const att of prepared.added) {
          const nativePath = att.file ? pathByFile.get(att.file) : undefined;
          built.push(nativePath ? { ...att, path: nativePath } : att);
        }
      }

      for (const item of pathOnlyItems) {
        if (attachmentsRef.current.length + built.length >= ASSISTANT_MAX_ATTACHMENTS) {
          notice = notice ?? `单次最多附带 ${ASSISTANT_MAX_ATTACHMENTS} 个项目`;
          break;
        }
        if (item.path) {
          built.push(createAttachmentFromOsPath(item.path, item.isDir));
        }
      }

      if (
        !mountedRef.current ||
        settingsStore.get().server !== startServer ||
        assistantStore.get().resetSeq !== startResetSeq
      ) {
        revokeAttachmentPreviews(built);
        return;
      }
      if (notice) toast(notice, built.length === 0);
      if (built.length > 0) {
        addAttachments(built, focusSnap);
      }
    },
    [addAttachments, toast],
  );

  const insertClipboardFallbackText = useCallback(
    (plainText: string, focusSnap?: ComposerSelectionSnapshot | null) => {
      if (!plainText || !mountedRef.current) return;
      const api = composerApiRef.current;
      const el = api?.textareaRef.current ?? null;
      if (!el) return;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const curValue = el.value;
      const isFocused = active === el;
      const { start, end } = resolveDeferredInsertionSelection({
        curInput: curValue,
        insertRange: focusSnap
          ? {
              start: focusSnap.start,
              end: focusSnap.end,
              snapshotValue: focusSnap.value,
              hadFocus: focusSnap.hadFocus,
            }
          : undefined,
        isFocused,
        selectionStart: el.selectionStart,
        selectionEnd: el.selectionEnd,
        lastCaret: focusSnap?.end ?? null,
      });
      const nextValue = `${curValue.slice(0, start)}${plainText}${curValue.slice(end)}`;
      const nextCaret = start + plainText.length;
      const shouldFocus = shouldRestoreComposerFocus(el, active, Boolean(focusSnap?.hadFocus));
      composerEditSeqRef.current += 1;
      composerSelectionEpochRef.current += 1;
      api?.applyValue(nextValue, nextCaret, shouldFocus);
      setText(nextValue);
    },
    [],
  );

  const intraWindowDragRef = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const markStart = () => {
      intraWindowDragRef.current = true;
    };
    const markEnd = () => {
      intraWindowDragRef.current = false;
    };
    window.addEventListener("dragstart", markStart, true);
    window.addEventListener("dragend", markEnd, true);
    window.addEventListener("drop", markEnd, true);
    window.addEventListener("blur", markEnd);
    return () => {
      window.removeEventListener("dragstart", markStart, true);
      window.removeEventListener("dragend", markEnd, true);
      window.removeEventListener("drop", markEnd, true);
      window.removeEventListener("blur", markEnd);
    };
  }, []);

  const isIgnoredInternalDrag = (e: DragEvent<HTMLDivElement>): boolean =>
    hasTabDrag(e) ||
    hasPanelDrag(e) ||
    hasPaneDrag(e) ||
    hasSpaceDrag(e) ||
    (!hasWorkspaceDrag(e) && intraWindowDragRef.current);

  const hasAcceptedDropType = (e: DragEvent<HTMLDivElement>): boolean => {
    if (hasWorkspaceDrag(e)) return true;
    const types = Array.from(e.dataTransfer?.types ?? []);
    return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
  };

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (isIgnoredInternalDrag(e) || !hasAcceptedDropType(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (isIgnoredInternalDrag(e) || !hasAcceptedDropType(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (isIgnoredInternalDrag(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (isIgnoredInternalDrag(e)) return;
    dragDepthRef.current = 0;
    setDragOver(false);

    const wsItem = readWorkspaceDrag(e);
    if (wsItem) {
      e.preventDefault();
      e.stopPropagation();
      endWorkspaceDrag();
      addAttachments([createAttachmentFromWorkspaceDrag(wsItem)]);
      return;
    }

    const snap = snapshotDroppedDataTransfer(e.dataTransfer);
    const droppedText = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
    const hasFilesPayload =
      snap.entries.length > 0 ||
      snap.files.length > 0 ||
      Boolean(e.dataTransfer?.types?.includes("Files"));

    if (!hasFilesPayload) {
      const snip = createAttachmentFromDroppedText(droppedText);
      if (snip) {
        e.preventDefault();
        e.stopPropagation();
        addAttachments([snip]);
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    void (async () => {
      const collected = await collectDroppedFilesSafe(snap, { maxFiles: ASSISTANT_MAX_ATTACHMENTS });
      if (collected.files.length > 0) {
        await attachBrowserFiles(collected.files);
        return;
      }
      if (native.available()) {
        const osItems = filterTrustedOsDraggedItems(snap, await readOsDraggedPaths());
        if (osItems.length > 0) {
          const built = osItems
            .slice(0, ASSISTANT_MAX_ATTACHMENTS)
            .map((it) => createAttachmentFromOsPath(it.path, it.isDir));
          addAttachments(built);
          return;
        }
      }
      if (collected.skippedDirs.length > 0) {
        const dirs = collected.skippedDirs
          .slice(0, ASSISTANT_MAX_ATTACHMENTS)
          .map((d) => createAttachmentFromOsPath(d, true));
        addAttachments(dirs);
      }
    })();
  };

  const onComposerPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    composerApiRef.current?.cancelStaleComposition();
    const el = e.currentTarget;
    const snap = captureComposerSelectionSnapshot(
      el,
      typeof document !== "undefined" ? document.activeElement : null,
      composerSelectionEpochRef.current,
    );
    const files = extractClipboardDataFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void attachBrowserFiles(files, snap);
      return;
    }
    tryHandleAssistantNativeClipboardPaste({
      clipboardData: e.clipboardData,
      preventDefault: () => e.preventDefault(),
      maxFiles: ASSISTANT_MAX_ATTACHMENTS,
      onNativeItems: (items) => attachNativeClipboardItems(items, snap),
      onFallbackText: (plainText) => insertClipboardFallbackText(plainText, snap),
    });
  };

  useEffect(() => {
    if (parked || typeof window === "undefined") return;
    const onScopedPanePaste = (e: globalThis.ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const root = paneRootRef.current;
      if (!root || root.getClientRects().length === 0) return;
      const ta = composerApiRef.current?.textareaRef.current ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const selectionAnchor =
        typeof window.getSelection === "function" ? (window.getSelection()?.anchorNode ?? null) : null;
      const hasOpenDialog = Boolean(
        typeof document !== "undefined" &&
          document.querySelector('[role="dialog"], [role="alertdialog"], .pk-modal'),
      );
      if (
        !isScopedPanePasteEligible({
          paneRoot: root,
          composerTextarea: ta,
          eventTarget: e.target,
          activeElement: active,
          selectionAnchorNode: selectionAnchor,
          allowBodyFallback: fullStage && !hasOpenDialog,
        })
      ) {
        return;
      }
      const dt = e.clipboardData;
      const files = extractClipboardDataFiles(dt);
      if (files.length > 0) {
        e.preventDefault();
        composerApiRef.current?.cancelStaleComposition();
        if (ta) ta.focus({ preventScroll: true });
        const snap = captureComposerSelectionSnapshot(
          ta,
          ta ?? active,
          composerSelectionEpochRef.current,
        );
        void attachBrowserFiles(files, snap);
        return;
      }
      const snap = captureComposerSelectionSnapshot(
        ta,
        ta ?? active,
        composerSelectionEpochRef.current,
      );
      tryHandleAssistantNativeClipboardPaste({
        clipboardData: dt,
        preventDefault: () => {
          e.preventDefault();
          composerApiRef.current?.cancelStaleComposition();
          if (ta) ta.focus({ preventScroll: true });
        },
        maxFiles: ASSISTANT_MAX_ATTACHMENTS,
        onNativeItems: (items) => attachNativeClipboardItems(items, snap),
        onFallbackText: (plainText) => insertClipboardFallbackText(plainText, snap),
      });
    };
    window.addEventListener("paste", onScopedPanePaste);
    return () => window.removeEventListener("paste", onScopedPanePaste);
  }, [attachBrowserFiles, attachNativeClipboardItems, fullStage, insertClipboardFallbackText, parked]);

  const items = useMemo<AssistantItem[]>(() => {
    const chat = projectAssistantChat(relayItems);
    return driverMode === "agent" ? [...chat, ...projectAssistantChat(driverMessages)].sort((a, b) => a.ts - b.ts) : chat;
  }, [driverMessages, driverMode, relayItems]);

  const canWatchMain = loaded && items.length > 0;
  useEffect(() => (direct || parked || (typeof canWatchMain === "boolean" && !canWatchMain)) ? undefined : acquireAssistantWatch(), [direct, parked, typeof canWatchMain === "boolean" ? canWatchMain : true]);

  useEffect(() => {
    if (!direct && (link === "online" || isMockServer(server))) {
      const controller = new AbortController();
      void loadAssistant({ force: true, signal: controller.signal });
      return () => controller.abort();
    }
  }, [link, server]);

  const busy = relayBusy || sending || (driverMode === "agent" && driverBusy);
  // Project notifications out of the transcript, but keep the fact that a new
  // wake-up followed the previous reply. The old reply must not own that turn.
  const tail = relayItems.at(-1);
  const afterNotice = Boolean(!direct && tail?.notice && (tail.ts ?? 0) >= (items.at(-1)?.ts ?? 0));
  const turn = useMemo(() => resolveAssistantTurn(items, direct?.busy ?? busy, afterNotice),
    [items, direct?.busy, busy, afterNotice]);
  const threadSig = useMemo(
    () => computeAssistantThreadSignature(items, busy, busyLabel),
    [items, busy, busyLabel],
  );

  const composerWrapRef = useRef<HTMLDivElement>(null);
  const lastThreadScrollMetricsRef = useRef({ top: 0, height: 0, client: 0 });
  const scrollIntentRef = useRef<ScrollIntentSnapshot>(createInitialScrollIntentSnapshot());
  const lastTouchYRef = useRef<number | null>(null);

  const pinScrollerInstant = useCallback((el: HTMLDivElement, toAbsoluteBottom = false) => {
    const rawTarget = toAbsoluteBottom ? el.scrollHeight : resolveAssistantPinnedScrollTop(el);
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = Math.max(0, Math.min(rawTarget, maxTop));
    if (Math.abs(el.scrollTop - target) <= 0.5) {
      lastThreadScrollMetricsRef.current = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
      return;
    }
    beginInstantProgrammaticScroll(scrollIntentRef.current, target);
    el.scrollTop = target;
    lastThreadScrollMetricsRef.current = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
  }, []);

  const smoothScrollCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { smoothScrollCleanupRef.current?.(); clearProgrammaticScrollLatch(scrollIntentRef.current); }, []);

  const scrollToLatest = useCallback((smooth = false) => {
    const el = listRef.current;
    if (!el) return;
    smoothScrollCleanupRef.current?.();
    clearProgrammaticScrollLatch(scrollIntentRef.current);
    scrollIntentRef.current.lastUpwardInputAtMs = Number.NEGATIVE_INFINITY;
    scrollIntentRef.current.scrollbarDragging = false;
    pinnedToBottomRef.current = true;
    setShowJumpToLatest(false);
    if (smooth && typeof el.scrollTo === "function") {
      const SMOOTH_SCROLL_SETTLE_MS = 450;
      let released = false;
      scrollIntentRef.current.programmaticScrollDepth += 1;
      const release = () => {
        if (released) return;
        released = true;
        if (smoothScrollCleanupRef.current === release) smoothScrollCleanupRef.current = null;
        el.removeEventListener("scrollend", release);
        window.clearTimeout(timer);
        scrollIntentRef.current.programmaticScrollDepth = Math.max(0, scrollIntentRef.current.programmaticScrollDepth - 1);
      };
      const timer = window.setTimeout(release, SMOOTH_SCROLL_SETTLE_MS);
      el.addEventListener("scrollend", release, { once: true });
      smoothScrollCleanupRef.current = release;
      el.scrollTo({ top: resolveAssistantPinnedScrollTop(el), behavior: "smooth" });
    } else {
      pinScrollerInstant(el);
    }
  }, [pinScrollerInstant]);

  const handleThreadScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    if (items.length === 0 && !busy) {
      pinnedToBottomRef.current = true;
      lastThreadScrollMetricsRef.current = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
      setShowJumpToLatest(false);
      return;
    }
    const prev = lastThreadScrollMetricsRef.current;
    const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isProgrammatic = consumeProgrammaticScrollEcho(scrollIntentRef.current, el.scrollTop);
    const transition = evaluateAssistantScrollTransition({
      wasPinned: pinnedToBottomRef.current,
      prevScrollTop: prev.top,
      prevScrollHeight: prev.height > 0 ? prev.height : el.scrollHeight,
      prevClientHeight: prev.client > 0 ? prev.client : el.clientHeight,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasUpwardUserIntent: hasActiveUpwardUserIntent(scrollIntentRef.current, nowPerf),
      isProgrammatic,
    });
    pinnedToBottomRef.current = transition.pinned;
    lastThreadScrollMetricsRef.current = { top: transition.nextRecordedScrollTop, height: el.scrollHeight, client: el.clientHeight };
    if (transition.shouldRestoreBottom) pinScrollerInstant(el);
    setShowJumpToLatest(transition.showJumpToLatest && !isNearScrollBottom({ scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }));
  }, [items.length, busy, pinScrollerInstant]);

  const handleThreadWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (e.deltaY < 0) {
      smoothScrollCleanupRef.current?.();
      clearProgrammaticScrollLatch(scrollIntentRef.current);
      scrollIntentRef.current.lastUpwardInputAtMs = nowPerf;
      const el = listRef.current;
      if (el && el.scrollHeight > el.clientHeight + 2) pinnedToBottomRef.current = false;
    } else if (e.deltaY > 0) {
      scrollIntentRef.current.lastUpwardInputAtMs = Number.NEGATIVE_INFINITY;
    }
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof window === "undefined") return;
    const onTouchStart = (e: TouchEvent) => {
      lastTouchYRef.current = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y == null || lastTouchYRef.current == null) return;
      const dy = y - lastTouchYRef.current;
      lastTouchYRef.current = y;
      if (dy > 0.5) {
        clearProgrammaticScrollLatch(scrollIntentRef.current);
        scrollIntentRef.current.lastUpwardInputAtMs = performance.now();
        if (el.scrollHeight > el.clientHeight + 2) pinnedToBottomRef.current = false;
      } else if (dy < -0.5) {
        scrollIntentRef.current.lastUpwardInputAtMs = Number.NEGATIVE_INFINITY;
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (isPointerInScrollbarTrack(el, e.clientX, e.offsetX)) {
        scrollIntentRef.current.scrollbarDragging = true;
      }
    };
    const stopScrollbarDrag = () => {
      scrollIntentRef.current.scrollbarDragging = false;
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) {
        return;
      }
      if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) {
        scrollIntentRef.current.lastUpwardInputAtMs = performance.now();
      } else if (e.key === "End") {
        scrollIntentRef.current.lastUpwardInputAtMs = Number.NEGATIVE_INFINITY;
      }
    };
    const onPreserveAnchor = () => { pinnedToBottomRef.current = false; };
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("herdr:preserve-scroll-anchor", onPreserveAnchor);
    window.addEventListener("pointerup", stopScrollbarDrag, { passive: true });
    window.addEventListener("pointercancel", stopScrollbarDrag, { passive: true });
    window.addEventListener("blur", stopScrollbarDrag);
    return () => {
      el.removeEventListener("touchstart", onTouchStart); el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("pointerdown", onPointerDown); el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("herdr:preserve-scroll-anchor", onPreserveAnchor);
      window.removeEventListener("pointerup", stopScrollbarDrag); window.removeEventListener("pointercancel", stopScrollbarDrag);
      window.removeEventListener("blur", stopScrollbarDrag);
    };
  }, []);

  const hasThread = items.length > 0 || busy;
  useEffect(() => (!direct && showJumpToLatest ? acquireAssistantWatchPause() : undefined), [direct, showJumpToLatest]);
  // Synchronously pin populated conversations before paint so shrink-then-grow commits never leave scrollTop clamped upward.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (!hasThread) {
      pinnedToBottomRef.current = true;
      setShowJumpToLatest(false);
    }
    if (pinnedToBottomRef.current) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if ((items.length || busy) && resolveAssistantPinnedScrollTop(el) < maxTop) {
        pinScrollerInstant(el, false);
      } else {
        const target = items.length || busy ? maxTop : 0;
        if (Math.abs(el.scrollTop - target) > 0.5) { beginInstantProgrammaticScroll(scrollIntentRef.current, target); el.scrollTop = items.length || busy ? el.scrollHeight : 0; }
        lastThreadScrollMetricsRef.current = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
      }
    }
  }, [threadSig, hasThread, items.length, busy, pinScrollerInstant]);

  // Re-pin smoothly when streaming markdown, tool chains, images, composer growth, or window resize change layout.
  useEffect(() => {
    const el = listRef.current;
    const col = columnRef.current;
    const composerWrap = composerWrapRef.current;
    if ((!el && !col) || typeof ResizeObserver === "undefined") return;
    let roRaf: number | null = null;
    const syncLayout = () => {
      const scroller = listRef.current;
      if (!scroller) return;
      const compEl = composerWrapRef.current;
      if (compEl) {
        const nextVal = formatComposerClearanceCssValue(compEl.getBoundingClientRect().height);
        if (scroller.style.getPropertyValue("--asst-composer-clearance") !== nextVal) scroller.style.setProperty("--asst-composer-clearance", nextVal);
      }
      if (!hasThread) return;
      if (pinnedToBottomRef.current) {
        pinScrollerInstant(scroller);
      } else {
        setShowJumpToLatest(!isNearScrollBottom({ scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight }));
      }
    };
    const ro = new ResizeObserver(() => {
      // Defer DOM style writes & state updates to the next animation frame so observing
      // col/el/composerWrap never triggers a synchronous ResizeObserver delivery loop.
      if (typeof requestAnimationFrame !== "function") {
        syncLayout();
        return;
      }
      if (roRaf !== null) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = null;
        syncLayout();
      });
    });
    if (col) ro.observe(col);
    if (el) ro.observe(el);
    if (composerWrap) ro.observe(composerWrap);
    syncLayout();
    return () => {
      if (roRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(roRaf);
      }
      ro.disconnect();
    };
  }, [hasThread, pinScrollerInstant]);

  const handlePrefillPrompt = useCallback((prompt: string) => {
    setText(prompt);
    window.requestAnimationFrame(() => composerApiRef.current?.textareaRef.current?.focus());
  }, []);

  const inCall = !direct && !parked && (callStatus === "connecting" || callStatus === "ready");
  const callDuration = useCallClock(callStatus, callStartedAt, inCall);
  const sendLockRef = useRef(false);
  const quickTaskLockRef = useRef(false);
  const sendSeqRef = useRef(0);
  const clearComposerRef = useRef<() => void>(() => {});
  const readComposerRef = useRef<() => string>(() => "");
  const restoreComposerRef = useRef<(next: string) => void>(() => {});

  useEffect(() => {
    sendSeqRef.current += 1;
    sendLockRef.current = false;
    setSending(false);
  }, [server, resetSeq]);

  const runQuickTask = (
    channel: "direct" | "main" | "chip", submittedRaw: string, parsed: { title: string; dateKey: string; priority: "p0" | "p1" | "p2" },
    opts: { submittedEditSeq: number; sendServer: string | null; sendResetSeq: number; clearComposer: () => void; preferTodayLabel?: boolean; assignee?: { assigneeAgentKey: string; assigneeLabel: string }; onAgentNotice?: (r: Awaited<ReturnType<typeof createTaskFromAssistantDurable>>) => void },
  ) => submitAssistantQuickTaskDurable({
    scopeKey: `${opts.sendServer}|${settingsStore.get().deviceId}|${channel}`, submittedRaw, ...parsed, ...opts, toast,
    getCurrentEditSeq: () => composerEditSeqRef.current, getCurrentRaw: () => composer.readValue(),
    isSameSession: () => settingsStore.get().server === opts.sendServer && assistantStore.get().resetSeq === opts.sendResetSeq,
    createDurable: (p) => createTaskFromAssistantDurable(p.title, p),
  });

  const send = async (raw: string) => {
    const activeAttachments = attachmentsRef.current;
    const allowZeroLlmTask = !direct && isZeroLlmQuickTaskInput(raw, activeAttachments.length > 0);
    if (parked || (!canSendStageRef.current && !allowZeroLlmTask)) return;
    const submission = buildAssistantMultimodalSubmission(raw, activeAttachments);
    const t = submission.text.trim();
    const hasImages = submission.images.length > 0;
    if ((!t && !hasImages) || sendLockRef.current) return;
    const textCheck = validateAssistantUserText(t);
    if (!textCheck.ok) { toast(textCheck.message, true); return; }
    const mySendSeq = ++sendSeqRef.current; sendLockRef.current = true; setSending(true);
    if (isStartLayoutRef.current && composerWrapRef.current) pendingFirstSendFlipTopRef.current = composerWrapRef.current.getBoundingClientRect().top;
    scrollIntentRef.current.lastUpwardInputAtMs = Number.NEGATIVE_INFINITY; scrollIntentRef.current.scrollbarDragging = false;
    pinnedToBottomRef.current = true; setShowJumpToLatest(false);
    const previousDraft = raw, sendServer = settingsStore.get().server, sendDeviceId = settingsStore.get().deviceId, sendResetSeq = assistantStore.get().resetSeq;
    let clearedNow = false, editSeqAfterClear = composerEditSeqRef.current, attachmentsRestored = false, rollbackHandled = false, restoredEditSeq = -1;
    let draftTx: { scope: string | null; clearedEditSeq: number } | null = null;
    const isSameScope = () => settingsStore.get().server === sendServer && settingsStore.get().deviceId === sendDeviceId && assistantStore.get().resetSeq === sendResetSeq;
    const clearInputs = () => {
      if (clearedNow) return;
      clearedNow = true;
      if (!direct && typeof beginMainDraftSend === "function") draftTx = beginMainDraftSend(sendResetSeq);
      setText(""); clearComposerRef.current();
      if (activeAttachments.length > 0) setAttachments([]);
      editSeqAfterClear = composerEditSeqRef.current;
    };
    const submitEditSeq = composerEditSeqRef.current;
    try {
      if (direct) {
        const shortcut = !activeAttachments.length && /^\/(?:task|todo)(?:\s|$)/i.test(t) ? parseAssistantQuickTaskAction(t) : null;
        if (shortcut && shortcut.kind !== "none" && shortcut.kind !== "task") { toast(shortcut.message, true); return; }
        if (shortcut?.kind === "task") { await runQuickTask("direct", raw, shortcut, { submittedEditSeq: submitEditSeq, sendServer, sendResetSeq, clearComposer: clearInputs }); return; }
        requestAnimationFrame(() => scrollToLatest(false));
        await direct.send(t, submission.images);
        if (activeAttachments.length && composerEditSeqRef.current === submitEditSeq) revokeAttachmentPreviews(activeAttachments);
        return;
      }
      const quickRes = !activeAttachments.length && t ? parseAssistantQuickTaskAction(t) : null;
      if (quickRes && quickRes.kind !== "none" && quickRes.kind !== "task") { toast(quickRes.message, true); return; }
      if (quickRes?.kind === "task") {
        const assignee = driverMode === "agent" && effectiveDriverAgent ? { assigneeAgentKey: effectiveDriverAgent.key, assigneeLabel: effectiveDriverAgent.title || effectiveDriverAgent.localId } : undefined;
        await runQuickTask("main", raw, quickRes, {
          submittedEditSeq: submitEditSeq, sendServer, sendResetSeq, assignee,
          clearComposer: () => { clearInputs(); requestAnimationFrame(() => scrollToLatest(false)); },
          onAgentNotice: driverMode === "agent" ? (r) => { if (r.task) appendAgentDriverNotice(r.outcome === "local_pending" ? `已先把「${r.task.title}」暂存在本地待同步，联网后会自动上传。` : `好啦，已经帮你把「${r.task.title}」记到 ${r.task.dateKey.slice(5)} 的任务里了，点开任务页就能看或者直接派给对应 Agent。`, ["解析任务指令", `写入任务 · ${r.task.dateKey}`]); } : undefined,
        });
        return;
      }
      if (!canSendStageRef.current) return;
      if (driverMode === "agent") {
        if (!effectiveDriverAgent) { toast(explicitBindingOffline ? "草稿已保留。当前会话离线了，请换一个会话或改用模型回复。" : "还没有在线的会话，请先启动会话或改用模型回复。", true); return; }
        const driverText = t || (hasImages ? `附带图片：${submission.images.map((img) => img.name).join("、")}` : "");
        clearInputs(); requestAnimationFrame(() => scrollToLatest(false));
        await sendViaAgentDriver(driverText, effectiveDriverAgent);
      } else {
        clearInputs(); requestAnimationFrame(() => scrollToLatest(false));
        await sendToAssistant(t, {
          ...(hasImages ? { images: submission.images, previewAttachments: submission.previewAttachments } : {}),
          onFailedDelivery: ({ clientMessageId }) => {
            rollbackHandled = true;
            if (!isSameScope() || !clearedNow) return "restored";
            if (draftTx?.scope && typeof restoreMainDraftOnFailure === "function") {
              const res = restoreMainDraftOnFailure({ scope: draftTx.scope, epoch: sendResetSeq, clearedEditSeq: draftTx.clearedEditSeq, text: previousDraft, attachments: activeAttachments, clientMessageId });
              if (res === "restored" && mountedRef.current) { if (previousDraft) restoreComposerRef.current(previousDraft); if (activeAttachments.length > 0) setAttachments(activeAttachments); restoredEditSeq = composerEditSeqRef.current; }
              attachmentsRestored = true;
              return res;
            }
            const untouched = mountedRef.current && composerEditSeqRef.current === editSeqAfterClear && !readComposerRef.current().trim() && attachmentsRef.current.length === 0;
            if (untouched) {
              if (previousDraft) restoreComposerRef.current(previousDraft);
              if (activeAttachments.length > 0) { attachmentsRestored = true; setAttachments(activeAttachments); }
              restoredEditSeq = composerEditSeqRef.current;
              return "restored";
            }
            attachmentsRestored = true;
            return "retain";
          },
          onDeliveredLater: () => {
            if (!mountedRef.current || !isSameScope() || restoredEditSeq < 0 || composerEditSeqRef.current !== restoredEditSeq) return;
            if (readComposerRef.current() === previousDraft && attachmentsRef.current.length === activeAttachments.length) {
              setText(""); clearComposerRef.current();
              if (activeAttachments.length > 0) { setAttachments([]); revokeAttachmentPreviews(activeAttachments); }
              restoredEditSeq = -1;
            }
          },
        });
      }
      if (activeAttachments.length > 0) revokeAttachmentPreviews(activeAttachments);
    } catch (e) {
      const sameContext = isSameScope();
      if (!rollbackHandled && sameContext && clearedNow && mountedRef.current && composerEditSeqRef.current === editSeqAfterClear && !readComposerRef.current().trim() && attachmentsRef.current.length === 0) {
        if (previousDraft) restoreComposerRef.current(previousDraft);
        if (activeAttachments.length > 0) { attachmentsRestored = true; setAttachments(activeAttachments); }
      }
      if (clearedNow && !attachmentsRestored && activeAttachments.length > 0) revokeAttachmentPreviews(activeAttachments);
      if (sameContext && mountedRef.current) toast(assistantActionError(e, "消息未发送，请重试"), true);
    } finally {
      if (sendSeqRef.current === mySendSeq) { sendLockRef.current = false; setSending(false); }
    }
  };

  const handleComposerTextChange = useCallback((next: string) => {
    composerEditSeqRef.current += 1;
    composerSelectionEpochRef.current += 1;
    setText(next);
  }, []);

  const composer = useComposerInput(text, () => void send(composer.readValue()), undefined, undefined, handleComposerTextChange);
  composerApiRef.current = composer;
  clearComposerRef.current = composer.clearValue;
  readComposerRef.current = composer.readValue;
  restoreComposerRef.current = (next: string) => { setText(next); composer.setValue(next); };
  useDirectRetryPrefill(direct?.setRetryPrefill, composerApiRef, sendLockRef,
    Boolean(parked || busy || text || attachments.length), handleComposerTextChange);

  const startCall = async () => {
    setCallExpanded(true);
    const err = await startVoiceCall();
    if (err) {
      toast(assistantActionError(new Error(err), "通话连接失败"), true);
      dismissVoiceMessage();
    }
  };

  const customAssistantName = assistantAvatarStore.use((s) => s.customName);
  const assistantName = direct?.settings.bot.name ?? resolveAssistantDisplayName(customAssistantName, assistantCfg?.name);
  const mainStage = useMemo(
    () =>
      resolveAssistantStageState({
        items,
        busy,
        loaded,
        ready,
        error: assistantError,
        link,
        server,
        isMock: isMockServer(server),
        driverMode,
        hasEffectiveDriverAgent: Boolean(effectiveDriverAgent),
        hasPrimaryModel: Boolean(primaryModel),
        isAcpExecution,
        hasReadyLocalHarness: Boolean(firstReadyZeroStateHarness),
      }),
    [
      assistantError,
      busy,
      driverMode,
      effectiveDriverAgent,
      firstReadyZeroStateHarness,
      isAcpExecution,
      items,
      link,
      loaded,
      primaryModel,
      ready,
      server,
    ],
  );
  const stageState = direct?.stage ?? mainStage;
  const isStartLayout = stageState.isStartLayout;
  canSendStageRef.current = stageState.canSend;
  isStartLayoutRef.current = isStartLayout;

  const prevStartLayoutRef = useRef(isStartLayout);
  useLayoutEffect(() => {
    const fromStart = prevStartLayoutRef.current;
    prevStartLayoutRef.current = isStartLayout;
    const fromTop = pendingFirstSendFlipTopRef.current;
    pendingFirstSendFlipTopRef.current = null;
    if (fromStart === isStartLayout || !fromStart || isStartLayout) return;
    const root = typeof document !== "undefined" ? document.documentElement : null;
    const shouldAnimate = shouldAnimateFirstSendTransition({
      fromStart,
      toStart: isStartLayout,
      userInitiatedSend: fromTop !== null,
      reducedMotion: prefersReducedMotion(),
      documentVisible: typeof document === "undefined" || document.visibilityState === "visible",
      appFocused: !root || root.getAttribute("data-app-focused") !== "false",
      calmOrLowPower: Boolean(
        root &&
          (root.hasAttribute("data-calm") ||
            root.hasAttribute("data-blurred") ||
            root.hasAttribute("data-idle") ||
            root.hasAttribute("data-user-idle")),
      ),
    });
    if (!shouldAnimate || fromTop === null || !composerWrapRef.current) return;
    const toTop = composerWrapRef.current.getBoundingClientRect().top;
    const deltaY = fromTop - toTop;
    if (Math.abs(deltaY) > 2 && typeof composerWrapRef.current.animate === "function") {
      composerWrapRef.current.animate(
        [
          { transform: `translate3d(0, ${Math.round(deltaY)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      );
    }
    setFirstMsgEntering(true);
    const timer = window.setTimeout(() => setFirstMsgEntering(false), 180);
    return () => window.clearTimeout(timer);
  }, [isStartLayout]);

  const startNeedsYouHint = useMemo<StartNeedsYouHint | null>(() => {
    const rawItems = needsYouSnapshot?.items ?? [];
    const chosen = rawItems.find((it) => it.urgency === "now") ?? rawItems[0];
    if (!chosen || !chosen.title?.trim()) return null;
    return {
      id: chosen.id,
      source: chosen.source,
      sourceLabel: NEEDS_YOU_SOURCE_LABELS[chosen.source] ?? "待确认",
      title: chosen.title.trim(),
      summary: chosen.summary,
      actionLabel: chosen.actionLabel || "去处理",
      agentKey: chosen.agentKey,
      botId: chosen.botId ?? chosen.projectId,
    };
  }, [needsYouSnapshot]);

  const hasPriorContext = Boolean(
    (memoryCount !== null && memoryCount > 0) ||
      reminders.length > 0 ||
      openTasksCount > 0 ||
      onlineAgents.length > 0 ||
      projectBotCount > 0,
  );

  const handleRetryLoad = useCallback(() => {
    setRetryingLoad(true);
    void loadAssistant({ force: true }).finally(() => {
      if (mountedRef.current) setRetryingLoad(false);
    });
  }, []);

  const handleSelectStartSuggestion = useCallback((suggestionDraft: string) => {
    const cur = composerApiRef.current?.readValue() ?? "";
    const { nextDraft, applied } = applyStartSuggestionDraft(cur, suggestionDraft);
    if (applied) {
      composerEditSeqRef.current += 1;
      composerSelectionEpochRef.current += 1;
      setText(nextDraft);
      composerApiRef.current?.applyValue(nextDraft, nextDraft.length, true);
    } else {
      composerApiRef.current?.textareaRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const handleOpenNeedsYouHint = useCallback(
    (hint: StartNeedsYouHint) => {
      if (hint.agentKey) {
        onOpenAgent(hint.agentKey);
      } else if (hint.botId) {
        openBotDirectSideSurface(hint.botId, "chat");
      } else if (hint.source === "schedule") {
        openTasksTab();
      } else {
        openBotActivityPanel("overview");
      }
    },
    [onOpenAgent],
  );

  const welcomeGreetingBubble =
    blockedCount > 0
      ? `有 ${blockedCount} 个在等你点头呢`
      : workingCount > 0
        ? `正盯着 ${workingCount} 个在跑的活`
        : "嗨！";
  const hasPairedHost = Object.values(devicesMap).some((d) => d.kind === "host");
  const headerSub = busy && !compactPhone
    ? busyLabel || (driverMode === "agent" ? "正在帮你处理…" : "正在帮你看一眼…")
    : driverMode === "agent"
      ? effectiveDriverAgent
        ? `由 ${effectiveDriverAgent.title || effectiveDriverAgent.localId} 回复`
        : "尚未选择在线会话"
      : !hasPairedHost
        ? (compactPhone ? "" : "尚未连接电脑")
        : !compactPhone && (voice || isMockServer(server))
          ? "盯着所有电脑 · 文字与语音随时可用"
          : "盯着所有电脑";
  const showCallBtn = (voice || isMockServer(server)) && !inCall;
  const phone = compactPhone && !parked ? <AssistantCompactPhone onOpenAdvancedMemories={onOpenAdvancedMemories} /> : null;
  const canSendNow = composer.hasText || attachments.length > 0;
  const zeroLlmTaskReady = !direct && isZeroLlmQuickTaskInput(text, attachments.length > 0);
  const canDispatchSend = canSendNow && (stageState.canSend || zeroLlmTaskReady);
  const stagedDropRailItems = useMemo(
    () => toDropRailStagedAttachments(attachments),
    [attachments],
  );
  const convoCtx = useMemo(() => selectLatestConversationContext(items), [items]);
  const presence = useMemo(() => conversationPresence({
    busy, busyLabel, text, blockedCount: direct?.blockedCount ?? blockedCount, context: convoCtx,
  }), [busy, busyLabel, text, blockedCount, convoCtx, direct?.blockedCount]);
  const { liveMood, liveExpression } = presence;
  const handoff = useAssistantStageHandoff(Boolean(fullStage && !parked));

  return (
    <PocketMotionScope anchor={paneRootRef}>
    <div inert={parked} style={parked ? { display: "none" } : undefined} data-conversation={direct ? "direct" : "main"} data-handoff-phase={handoff.phase !== "idle" ? handoff.phase : undefined} data-handoff-dir={handoff.phase !== "idle" && handoff.direction ? handoff.direction : undefined}
      ref={paneRootRef}
      className={`${fullStage ? "assistant-pane-root is-full-stage is-dot-stage" : "assistant-pane-root"}${dragOver ? " is-drag-over" : ""}`}
      data-chatui-parity="1"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Hidden native file pickers triggered via `+` and image buttons */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          if (picked.length > 0) void attachBrowserFiles(picked);
          e.target.value = "";
        }}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          if (picked.length > 0) void attachBrowserFiles(picked);
          e.target.value = "";
        }}
      />

      {/* Full-stage frosted drag-drop veil */}
      {dragOver ? (
        <div className="asst-drop-veil" data-testid="assistant-drop-veil" aria-live="polite">
          <div className="asst-drop-card">
            <span className="asst-drop-ic">
              <Upload size={20} />
            </span>
            <strong>松手发给{assistantName}</strong>
            <span>支持拖入文件、图片、文件夹、工作区代码或文本片段</span>
          </div>
        </div>
      ) : null}

      {direct ? (fullStage && direct.stagePortrait ? direct.stagePortrait(presence) : null) : (onToggleProfile || (fullStage && !compactPhone)) ? (
        <AssistantAvatarChooser variant="stage" assistantName={assistantName} busy={busy} mood={liveMood}
          expression={liveExpression} onToggleProfile={onToggleProfile} profileOpen={profileOpen} />
      ) : fullStage ? (
        !isStartLayout ? (
          <div className="asst-dot-top-bar" data-testid="assistant-dot-top-hero">
            <div className="asst-dot-top-spacer" aria-hidden="true" />
            <div className="asst-dot-mascot-anchor-host" data-anchor="asst-dot-mascot-anchor">
              <AssistantAvatarChooser
                variant="header"
                assistantName={assistantName}
                busy={busy}
                mood={liveMood}
                expression={liveExpression}
                driverLabel={
                  driverMode === "agent" && effectiveDriverAgent
                    ? effectiveDriverAgent.title || effectiveDriverAgent.localId
                    : null
                }
              />
            </div>
            <div className="asst-dot-top-actions">
              <AssistantTeamHeaderButton />
              <button
                type="button"
                className="asst-memory-shortcut"
                data-testid="assistant-memory-shortcut"
                title={compactPhone || memoriesOpenMemo ? "打开随身备忘录" : memoryCount !== null ? `打开云端网状记忆（${memoryCount} 条）` : "打开云端网状记忆"}
                onClick={() => (onOpenMemories ? onOpenMemories() : openAssistantPhoneSettings("memories"))}
              >
                <Brain size={13} />
                <span>{compactPhone || memoriesOpenMemo ? "备忘录" : "记忆"}</span>
                {!(compactPhone || memoriesOpenMemo) && memoryCount !== null ? (
                  <span className="asst-memory-shortcut-count">{memoryCount}</span>
                ) : null}
              </button>
              {reminders.length > 0 ? (
                <PocketIconButton size="sm" tooltip={`提醒（${reminders.length}）`} onClick={() => setShowReminders(true)}>
                  <Bell size={14} />
                </PocketIconButton>
              ) : null}
              {showCallBtn ? (
                <PocketIconButton size="sm" tooltip="语音通话" onClick={() => void startCall()}>
                  <Phone size={14} />
                </PocketIconButton>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="asst-welcome-top-bar">
            <AssistantTeamHeaderButton />
            <button
              type="button"
              className="asst-memory-shortcut"
              data-testid="assistant-memory-shortcut"
              title={compactPhone || memoriesOpenMemo ? "打开随身备忘录" : memoryCount !== null ? `打开云端网状记忆（${memoryCount} 条）` : "打开云端网状记忆"}
              onClick={() => (onOpenMemories ? onOpenMemories() : openAssistantPhoneSettings("memories"))}
            >
              <Brain size={13} />
              <span>{compactPhone || memoriesOpenMemo ? "备忘录" : "记忆"}</span>
              {!(compactPhone || memoriesOpenMemo) && memoryCount !== null ? (
                <span className="asst-memory-shortcut-count">{memoryCount}</span>
              ) : null}
            </button>
          </div>
        )
      ) : (
        <div className="assistant-pane-header">
          <div className="assistant-pane-meta">
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <h2 className="cute-font assistant-pane-title">{assistantName}</h2>
              {driverMode === "agent" && effectiveDriverAgent ? (
                <button
                  type="button"
                  className="asst-header-agent-link"
                  title="打开当前会话"
                  onClick={() => onOpenAgent(effectiveDriverAgent.key)}
                >
                  <VendorIcon harness={effectiveDriverAgent.harness || "agent"} isShell={false} size={12} />
                  <span className="truncate">{effectiveDriverAgent.title || effectiveDriverAgent.localId}</span>
                  <ArrowUpRight size={11} />
                </button>
              ) : null}
            </div>
            <div className="faint assistant-pane-sub" title={headerSub}>{headerSub}</div>
            {phone}
          </div>
          <div className="assistant-pane-actions" data-pure-icon-bar={compactPhone || phoneHeader ? "1" : undefined}>
            <AssistantTeamHeaderButton compact={Boolean(compactPhone || phoneHeader)} />
            {onOpenTasks ? (compactPhone ? (
              <PocketIconButton size="sm" tooltip="任务" aria-label="任务" data-testid="mobile-open-tasks-btn" onClick={onOpenTasks}><CalendarDays size={16} /></PocketIconButton>
            ) : (
              <PocketButton size="sm" variant="soft" data-testid="mobile-open-tasks-btn" onClick={onOpenTasks}><CalendarDays size={13} /><span>任务</span></PocketButton>
            )) : null}
            {compactPhone ? (
              <PocketIconButton size="sm" tooltip="备忘录" aria-label="备忘录" data-testid="assistant-memory-shortcut" onClick={() => (onOpenMemories ? onOpenMemories() : openAssistantPhoneSettings("memories"))}><NotebookPen size={16} /></PocketIconButton>
            ) : (
              <PocketButton size="sm" variant="soft" data-testid="assistant-memory-shortcut" title={memoriesOpenMemo ? "打开随身备忘录" : undefined} onClick={() => (onOpenMemories ? onOpenMemories() : openAssistantPhoneSettings("memories"))}>
                <Brain size={13} /><span>{memoriesOpenMemo ? "备忘录" : memoryCount !== null ? `记忆 ${memoryCount}` : "记忆"}</span>
              </PocketButton>
            )}
            {reminders.length > 0 ? (compactPhone ? (
              <PocketIconButton size="sm" tooltip={`提醒（${reminders.length}）`} aria-label={`提醒（${reminders.length}）`} onClick={() => setShowReminders(true)}><Bell size={16} /></PocketIconButton>
            ) : (
              <PocketButton size="sm" variant="soft" onClick={() => setShowReminders(true)}><Bell size={13} /><span>提醒 {reminders.length}</span></PocketButton>
            )) : null}
            {showCallBtn ? (compactPhone ? (
              <PocketIconButton size="sm" tooltip="语音通话" aria-label="语音通话" onClick={() => void startCall()}><Phone size={16} /></PocketIconButton>
            ) : (
              <PocketButton size="sm" variant="soft" onClick={() => void startCall()}><Phone size={13} /><span>语音通话</span></PocketButton>
            )) : null}
          </div>
        </div>
      )}

      <div
        className="asst-stage-lower"
        data-stage-layout={isStartLayout ? "start" : "thread"}
        data-stage-state={stageState.kind}
        data-testid="assistant-stage-lower"
      >
      {direct && phone ? <div className="asst-compact-direct">{direct.header(presence)}{phone}</div> : direct?.header(presence)}
      {!isStartLayout && loaded && !ready && driverMode === "model" && !isMockServer(server) ? (
        <div className="assistant-pane-notice">
          <PocketCard soft>
            <div className="between wrap" style={{ gap: 8 }}>
              <div className="faint">先选一个模型，或让在线电脑上的助手来回复。</div>
              <PocketButton size="sm" variant="soft" onClick={() => (onOpenConfig ? onOpenConfig("models") : openAssistantPhoneSettings("models"))}>
                <Settings size={12.5} />
                <span>选择模型</span>
              </PocketButton>
            </div>
          </PocketCard>
        </div>
      ) : null}
      {!isStartLayout && stageState.canRetryLoad ? (
        <div className="assistant-pane-notice" data-testid="assistant-thread-load-error-retry">
          <PocketCard soft>
            <div className="between wrap" style={{ gap: 8 }}>
              <div className="faint">{assistantActionError(new Error(stageState.statusLine || ""), "同步历史记录失败，既有消息已保留。")}</div>
              <PocketButton size="sm" variant="soft" disabled={retryingLoad} onClick={handleRetryLoad}>
                <span>{retryingLoad ? "正在重试…" : "重试"}</span>
              </PocketButton>
            </div>
          </PocketCard>
        </div>
      ) : null}

      {/* Conversation history or centered start upper composition */}
      <div
        ref={listRef}
        className={`chat-scroll asst-chat-scroll${isStartLayout ? " is-welcome is-start-upper" : ""}`}
        onScroll={handleThreadScroll}
        onWheel={handleThreadWheel}
      >
        <div ref={columnRef} className={`asst-chat-column${isStartLayout ? " is-welcome" : ""}${firstMsgEntering ? " is-first-msg-entering" : ""}`}>
          {isStartLayout && direct ? (direct.startHero ? direct.startHero(presence) : direct.before) : isStartLayout ? (
            <AssistantStartHeader
              stageState={stageState}
              assistantName={assistantName}
              isFullDotStage={Boolean(onToggleProfile)} compactPhone={compactPhone || phoneHeader}
              retryingLoad={retryingLoad}
              welcomeMascotSlot={
                !onToggleProfile && !phoneHeader && (
                  <div className="asst-dot-welcome-mascot-wrap">
                    <AssistantAvatarChooser
                      variant="welcome"
                      assistantName={assistantName}
                      busy={busy}
                      mood={liveMood}
                      expression={liveExpression}
                      greetingBubble={welcomeGreetingBubble}
                    />
                  </div>
                )
              }
              onRetryLoad={handleRetryLoad}
              onPickEngine={() => setDriverMenuMode("model")}
              onOpenSettings={() => (onOpenConfig ? onOpenConfig("reply") : openAssistantPhoneSettings("reply"))}
              onOpenOnboarding={onOpenOnboarding}
            />
          ) : (
            <>
              {direct?.before}
              <AssistantMessages
                items={items}
                turn={turn}
                recoveries={direct?.recoveries}
                busyLabel={busyLabel} traceScopeKey={direct ? `bot:${direct.roomId}` : "assistant"} traceSurface={direct ? "collab_bot" : "assistant"}
                onOpenAgent={onOpenAgent}
                onOpenConfig={onOpenConfig}
                onPrefillPrompt={handlePrefillPrompt}
              />
              {direct ? direct.after : <ProjectOverviewStrip activeSessionKey={effectiveDriverAgent?.sessionKey} activeAgentKey={effectiveDriverAgent?.key} />}
              {!direct && !busy && driverMode === "model" && items.at(-1)?.role === "assistant" && items.at(-1)?.error ? (
                <AssistantReplyErrorRecoveryBar
                  executionMode={assistantCfg?.executionMode}
                  onPrimary={(isAcp) => {
                    if (isAcp) setDriverMenuMode("model");
                    else if (onOpenOnboarding) onOpenOnboarding();
                    else if (onOpenConfig) onOpenConfig("reply");
                    else openAssistantPhoneSettings("reply");
                  }}
                  onSecondary={(isAcp) =>
                    onOpenConfig ? onOpenConfig(isAcp ? "reply" : "models") : openAssistantPhoneSettings(isAcp ? "reply" : "models")
                  }
                />
              ) : null}
            </>
          )}
          {turn.standalone && !direct?.hasPreview ? (
            <div className="bubble-row assistant is-thinking-row">
              <AssistantThinkingOrb
                label={busyLabel || (driverMode === "agent" ? "正在转交并盯紧进度…" : "正在思考…")}
                mood={liveMood}
              />
            </div>
          ) : null}
          <div className="asst-scroll-bottom-sentinel" aria-hidden="true" />
        </div>
      </div>

      {/* Folded Call Bar */}
      {inCall && !callExpanded ? (
        <CallMiniBar
          duration={callDuration}
          onExpand={() => setCallExpanded(true)}
          onToggleMute={() => setVoiceMuted(!callMuted)}
          onHangup={() => hangupVoiceCall()}
        />
      ) : null}

      {/* Single mounted composer entity across all stage states (zero unmount/remount on handshake or first send) */}
      <div className="asst-composer-wrap" data-composer-layout={isStartLayout ? "start" : "thread"} ref={composerWrapRef}>
        <div className="composer-card is-dot-pill">
          <DropRail
            items={stagedDropRailItems}
            onRemove={removeAttachment}
            wrapperClassName="asst-att-strip"
            itemClassName="asst-att-chip"
            removeClassName="asst-att-remove"
            testId="assistant-attachments-strip"
          />

          <div className="composer-input-wrap">
            <textarea
              {...composer.textareaProps}
              onMouseDown={() => {
                composerSelectionEpochRef.current += 1;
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
                composer.textareaProps.onKeyDown(e);
              }}
              onPaste={onComposerPaste}
              placeholder={compactPhone || phoneHeader ? `给${assistantName}发消息…` : `给${assistantName}发消息，或直接拖进文件、图片、片段…`}
            />
          </div>
          <div className="composer-foot">
            <div className="composer-tools">
              <button
                type="button"
                className="asst-attach-btn"
                data-testid="assistant-attach-btn"
                title={compactPhone || phoneHeader ? "添加文件或图片" : "添加文件或图片（也可直接拖进窗口或粘贴）"}
                aria-label="添加附件"
                onClick={() => fileInputRef.current?.click()}
              >
                <Plus size={14} />
              </button>
              <button
                type="button"
                className="asst-attach-btn"
                data-testid="assistant-image-btn"
                title={compactPhone || phoneHeader ? "上传图片" : "上传图片（支持 PNG/JPEG/WebP/GIF，也可直接拖入或粘贴截图）"}
                aria-label="上传图片"
                onClick={() => imageInputRef.current?.click()}
              >
                <ImageIcon size={14} />
              </button>
              {direct ? <CollabBotModelControls settings={direct.settings} save={direct.save} disabled={busy} /> :
              <div className="asst-driver-picker-wrap" ref={driverMenuRef}>
                <div className="composer-model-combo" data-testid="assistant-composer-model-combo">
                  <button
                    ref={driverTriggerRef}
                    type="button"
                    className={`composer-model-btn asst-driver-trigger${driverMenuOpen ? " open" : ""}`}
                    data-testid="assistant-driver-switcher"
                    data-binding-offline={driverMode === "agent" && explicitBindingOffline ? "1" : "0"}
                    aria-haspopup="listbox"
                    aria-expanded={driverMenuOpen}
                    title={
                      driverMode === "agent" && explicitBindingOffline
                        ? "这个会话已离线，请另选会话或切回模型"
                        : "切换模型"
                    }
                    onClick={() => setDriverMenuMode((v) => (v === "model" ? null : "model"))}
                  >
                    {driverMode === "agent" ? (
                      <>
                        <VendorIcon harness={effectiveDriverAgent?.harness || "agent"} isShell={false} size={13} />
                        <span className="composer-model-label truncate">
                          {effectiveDriverAgent
                            ? (effectiveDriverAgent.title || effectiveDriverAgent.localId)
                            : explicitBindingOffline
                              ? "绑定会话已离线"
                              : "选择会话"}
                        </span>
                        {explicitBindingOffline ? (
                          <span className="asst-driver-kind-tag">离线</span>
                        ) : null}
                      </>
                    ) : assistantCfg?.executionMode === "acp" ? (
                      <>
                        {assistantCfg?.acp?.model ? (
                          <ModelBrandIcon model={assistantCfg.acp.model} provider={activeAcpHarness} size={13} />
                        ) : (
                          <VendorIcon harness={activeAcpHarness} isShell={false} size={13} />
                        )}
                        <span className="composer-model-label truncate">{activeAcpDisplayLabel}</span>
                      </>
                    ) : !primaryModel && firstReadyZeroStateHarness ? (
                      <>
                        <VendorIcon harness={firstReadyZeroStateHarness.id} isShell={false} size={13} />
                        <span className="composer-model-label truncate">{resolveCleanHarnessDisplayLabel({ id: firstReadyZeroStateHarness.id, label: firstReadyZeroStateHarness.label, models: firstReadyZeroStateHarness.models })}</span>
                      </>
                    ) : (
                      <>
                        {primaryModel ? (
                          <ModelBrandIcon model={primaryModel.model} provider={primaryModel.provider} size={13} />
                        ) : (
                          <Cpu size={13} />
                        )}
                        {stageState.kind === "no_model_empty" && !primaryModel ? null : (
                          <span className="composer-model-label truncate">{primaryModelShort}</span>
                        )}
                      </>
                    )}
                    {effectiveThinkingLevels.length === 0 ? <ChevronDown size={11} /> : null}
                  </button>

                  {effectiveThinkingLevels.length > 0 ? (() => {
                    const normThinking = (effectiveCurrentThinking || "").toLowerCase();
                    const isPersistent = normThinking === "persistent";
                    const isElevated =
                      normThinking === "high" ||
                      normThinking === "xhigh" ||
                      normThinking === "max" ||
                      normThinking === "ultra";
                    return (
                      <button
                        ref={effortTriggerRef}
                        type="button"
                        data-testid="assistant-effort-switcher"
                        aria-haspopup="dialog"
                        aria-expanded={effortMenuOpen}
                        aria-label={`选择推理强度，当前${effectiveCurrentThinking ? formatEffortLabel(effectiveCurrentThinking) : "默认"}`}
                        className={`composer-model-btn composer-effort-btn${effortMenuOpen ? " open" : ""}${isPersistent ? " is-persistent" : isElevated ? " is-elevated" : ""}`}
                        title={effectiveCurrentThinking ? `思考等级：${formatEffortLabel(effectiveCurrentThinking)}（点击切换）` : "思考等级：默认（点击切换）"}
                        onClick={() => setDriverMenuMode((v) => (v === "thinking" ? null : "thinking"))}
                      >
                        <span className="composer-effort-label truncate">
                          {effectiveCurrentThinking ? formatEffortLabel(effectiveCurrentThinking, true) : "默认"}
                        </span>
                        <ChevronDown size={10.5} />
                      </button>
                    );
                  })() : null}
                </div>

                {effortMenuOpen && popoverBox && effectiveThinkingLevels.length > 0 && typeof document !== "undefined"
                  ? createPortal(
                      <div
                        ref={popoverPortalRef}
                        className="asst-popover-portal"
                        style={{ ...toAnchoredPopoverStyle(popoverBox), ["--composer-portal-left" as string]: popoverBox.left + "px" }}
                      >
                        <PocketComposerArrival trigger={effortTriggerRef}><div className="model-pop is-effort-slider asst-effort-popover" role="dialog" aria-label="切换思考等级" data-testid="assistant-effort-popover">
                          <EffortSliderControl
                            levels={effectiveThinkingLevels}
                            currentLevel={effectiveCurrentThinking || ""}
                            allowReselect={effectiveThinkingTarget.kind === "http" ? !primaryModel?.effort : !assistantCfg?.acp?.effort}
                            modelLabel={effectiveThinkingTarget.modelId || (isAcpExecution ? activeAcpDisplayLabel : primaryModelShort)}
                            onSelect={(lvl) => {
                              if (effectiveThinkingTarget.kind === "http") void switchHttpModelEffort(lvl);
                              else void switchAcpEffort(lvl, { preserveExecutionMode: true });
                            }}
                            onOpenModels={() => setDriverMenuMode("model")}
                          />
                          <div className="asst-effort-default-bar">
                            <span>{effectiveCurrentThinking ? `已指定：${formatEffortLabel(effectiveCurrentThinking, true)}` : "当前：跟随模型默认"}</span>
                            {effectiveCurrentThinking ? (
                              <button
                                type="button"
                                className="asst-effort-default-btn"
                                data-testid="assistant-effort-reset-default"
                                onClick={() => {
                                  if (effectiveThinkingTarget.kind === "http") void switchHttpModelEffort(undefined);
                                  else void switchAcpEffort(undefined, { preserveExecutionMode: true });
                                }}
                              >
                                恢复默认
                              </button>
                            ) : null}
                          </div>
                        </div></PocketComposerArrival>
                      </div>,
                      document.body,
                    )
                  : null}

                {driverMenuOpen && popoverBox && typeof document !== "undefined"
                  ? createPortal(
                      <div
                        ref={popoverPortalRef}
                        className="asst-popover-portal"
                        style={{ ...toAnchoredPopoverStyle(popoverBox), ["--composer-portal-left" as string]: popoverBox.left + "px" }}
                      >
                        <PocketComposerArrival trigger={driverTriggerRef}><div className="asst-driver-popover is-unified" role="dialog" aria-label="选择回复模型" data-testid="assistant-driver-acp-section">
                          <AssistantUnifiedModelPopover
                            cfg={assistantCfg}
                            harnesses={acpHarnesses}
                            scanningHarnesses={scanningHarnesses}
                            onRefreshHarnesses={() => void refreshAcpHarnesses(true)}
                            driverMode={driverMode}
                            activeAgentKey={effectiveDriverAgent?.key ?? null}
                            onlineAgents={onlineAgents}
                            devicesMap={devicesMap}
                            onSelectAcp={(harnessId, modelId, effort) => void switchToAcpHarness(harnessId, modelId, effort)}
                            onSelectEffort={(effort) => void switchAcpEffort(effort)}
                            onSelectHttpModel={(ref) => void switchToHttpModel(ref)}
                            onSelectHttpEffort={(effort, ref) => void switchHttpModelEffort(effort, ref)}
                            onSelectLiveAgent={(a) => { setAssistantDriverMode("agent", a.key); setDriverMenuMode(null); }}
                            onOpenSettings={() => { setDriverMenuMode(null); if (onOpenConfig) onOpenConfig("reply"); else openAssistantPhoneSettings("reply"); }}
                            onOpenProviderSettings={() => { setDriverMenuMode(null); if (onOpenConfig) onOpenConfig("models"); else openAssistantPhoneSettings("models"); }}
                            testId="composer-unified-model-popover"
                          />
                        </div></PocketComposerArrival>
                      </div>,
                      document.body,
                    )
                  : null}
              </div>}
              {!direct && <CollabRosterButton onClick={openRoster} />}
              <button
                type="button"
                className="asst-quick-task-chip"
                data-testid="assistant-quick-task-btn"
                aria-label="记任务"
                title="把草稿记为任务"
                onClick={() => {
                  if (quickTaskLockRef.current || sendLockRef.current) return;
                  const rawCur = composer.readValue(); const cur = rawCur.trim();
                  if (!cur) { setText("/task "); return; }
                  const res = parseAssistantQuickTaskAction(cur, { allowBareText: true });
                  if (res.kind !== "none" && res.kind !== "task") { toast(res.message, true); return; }
                  if (res.kind === "task") {
                    quickTaskLockRef.current = true;
                    void runQuickTask("chip", rawCur, res, { submittedEditSeq: composerEditSeqRef.current, sendServer: settingsStore.get().server, sendResetSeq: assistantStore.get().resetSeq, preferTodayLabel: true, clearComposer: () => { setText(""); clearComposerRef.current(); } }).finally(() => { quickTaskLockRef.current = false; });
                  }
                }}
              >
                <CalendarPlus size={12.5} />
                <span>记任务</span>
              </button>
            </div>
            <div className="composer-actions">
              {showJumpToLatest && !isStartLayout ? (
                <button
                  type="button"
                  className="asst-jump-latest-btn"
                  data-testid="assistant-jump-latest"
                  aria-label={busy ? "回到最新进展" : "回到最新消息"}
                  title={busy ? "回到最新进展" : "回到最新消息"}
                  onClick={() => scrollToLatest(true)}
                >
                  <ArrowDown size={15} aria-hidden="true" />
                </button>
              ) : null}
              {busy ? (
                <>
                  {!direct && canSendNow ? (
                    <PocketButton
                      size="sm"
                      className="composer-send is-dot-action"
                      data-testid="assistant-send-btn"
                      disabled={sending}
                      aria-label="发送并切换指令"
                      title="立即中断当前回复并执行新指令"
                      onClick={() => void send(composer.readValue())}
                    >
                      <ArrowUp size={15} />
                    </PocketButton>
                  ) : null}
                  <button
                    type="button"
                    className="composer-stop-btn is-dot-action"
                    data-testid="assistant-stop-btn"
                    aria-label="停止当前回复"
                    title="停止当前回复"
                    onClick={() => {
                      if (direct) { void direct.stop(); return; }
                      if (driverMode === "agent") {
                        const tasks: Array<Promise<unknown>> = [stopAgentDriverTurn(effectiveDriverAgent)];
                        if (relayBusy) {
                          tasks.push(stopAssistantTurn());
                        }
                        void Promise.all(tasks).catch((e) => {
                          toast(assistantActionError(e, "停止回复失败"), true);
                        });
                        return;
                      }
                      void stopAssistantTurn().catch((e) => {
                        toast(assistantActionError(e, "停止回复失败"), true);
                      });
                    }}
                  >
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                      <rect x="2" y="2" width="8" height="8" rx="1.5" />
                    </svg>
                  </button>
                </>
              ) : !compactPhone && !direct && !canSendNow && stageState.canSend && showCallBtn ? (
                <PocketIconButton active className="composer-send is-dot-action" tooltip="语音通话" onClick={() => void startCall()}>
                  <Phone size={15} />
                </PocketIconButton>
              ) : (
                <PocketButton
                  size="sm"
                  className="composer-send is-dot-action"
                  data-testid="assistant-send-btn"
                  disabled={!canDispatchSend || sending}
                  aria-label={zeroLlmTaskReady && !stageState.canSend ? "记任务" : "发送"}
                  title={zeroLlmTaskReady && !stageState.canSend ? "直接记录任务（无需对话模型）" : !stageState.canSend ? (stageState.statusLine || "当前暂不可发送") : "发送"}
                  onClick={() => void send(composer.readValue())}
                >
                  <ArrowUp size={15} />
                </PocketButton>
              )}
            </div>
          </div>
        </div>
      </div>
      {isStartLayout && !direct ? (
        <AssistantStartFooter
          stageState={stageState}
          hasPriorContext={hasPriorContext}
          needsYouItem={startNeedsYouHint}
          readyLocalHarness={
            firstReadyZeroStateHarness
              ? { id: firstReadyZeroStateHarness.id, label: firstReadyZeroStateHarness.label }
              : null
          }
          showZeroStateHarnessHint={!primaryModel && !isAcpExecution && Boolean(firstReadyZeroStateHarness)}
          showOnboardingLink={Boolean(assistantCfg && !assistantCfg.onboardingCompleted && onOpenOnboarding)}
          onSelectSuggestion={handleSelectStartSuggestion}
          onOpenNeedsYou={handleOpenNeedsYouHint}
          onPickEngine={() => setDriverMenuMode("model")}
          onOpenOnboarding={onOpenOnboarding}
        />
      ) : null}
      </div>

      {/* Scoped Call View */}
      {inCall && callExpanded ? (
        <CallOverlay onMinimize={() => setCallExpanded(false)} duration={callDuration} />
      ) : null}

      <AssistantRemindersModal
        open={showReminders}
        onOpenChange={setShowReminders}
        reminders={reminders}
        onDeleteReminder={(id) =>
          void deleteAssistantReminder(id).catch((e) => toast(assistantActionError(e, "删除提醒失败"), true))
        }
      />
    </div>
    </PocketMotionScope>
  );
}

const BROWSER_STEP_LABELS: Record<string, string> = {
  open: "打开网页",
  goto: "打开网页",
  snapshot: "读取页面",
  scroll: "滚动页面",
  click: "点击元素",
  fill: "填写输入",
  type: "输入文字",
  press: "发送按键",
  tabs: "查看标签页",
  screenshot: "截取画面",
  wait: "等待页面就绪",
  back: "返回上页",
  forward: "前进下页",
  reload: "刷新页面",
  resume: "交还控制权",
  batch: "批量操作浏览器",
  visual_tags: "视觉地标定位",
  visual_diff: "校验画面变化",
  drag: "拖拽元素",
  key_down: "按住按键",
  key_up: "松开按键",
  mouse_down: "按住鼠标",
  mouse_up: "松开鼠标",
  mouse_move: "移动光标",
  verify: "校验页面状态",
};

function formatCompactExecStep(raw: string): string {
  const trimmed = raw.trim();
  const bMatch = /^浏览器\s+([a-zA-Z_-]+)(?:\s+(.*))?$/.exec(trimmed);
  if (bMatch) {
    const op = bMatch[1]!.toLowerCase();
    const label = BROWSER_STEP_LABELS[op] ?? `浏览器 ${bMatch[1]}`;
    const rest = bMatch[2]?.trim();
    return rest ? `${label} · ${rest}` : label;
  }
  const cuMatch = /^OpenCU\s+([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed);
  if (cuMatch) {
    const rest = cuMatch[2]?.trim();
    return rest ? `桌面操控 · ${cuMatch[1]} ${rest}` : `桌面操控 · ${cuMatch[1]}`;
  }
  return trimmed;
}

export function collapseConsecutiveExecSteps(steps: readonly string[]): Array<{ label: string; count: number; raw: string }> {
  const out: Array<{ label: string; count: number; raw: string }> = [];
  for (const s of steps) {
    const label = formatCompactExecStep(s);
    const prev = out[out.length - 1];
    if (prev && prev.label === label) {
      prev.count += 1;
    } else {
      out.push({ label, count: 1, raw: s });
    }
  }
  return out;
}

export function summarizeExecStepsCompact(steps: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const s of steps) {
    const label = formatCompactExecStep(s);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .slice(0, 3)
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(" · ");
}

/** Isolated 1s elapsed timer leaf (0 parent re-renders, pauses on hidden/occluded window, cleans up immediately). */
const AssistantLiveElapsedClock = memo(function AssistantLiveElapsedClock({
  active,
  startedAt,
}: {
  active: boolean;
  startedAt?: number;
}) {
  const [fallback] = useState(Date.now);
  const anchor = startedAt && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : fallback;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    return subscribeSecondTick((ts) => setNowMs(ts));
  }, [active]);

  if (!active) return null;
  const elapsedLabel = formatLiveElapsedDuration(nowMs - anchor);
  return (
    <span className="asst-live-turn-elapsed num" data-testid="assistant-live-elapsed">
      {elapsedLabel}
    </span>
  );
});

/** Calm monochrome live footer replacing finished-looking timestamps while an assistant turn is in-flight. */
export const AssistantLiveTurnFooter = memo(function AssistantLiveTurnFooter({
  active,
  busyLabel,
  startedAt,
}: {
  active: boolean;
  busyLabel?: string | null;
  startedAt?: number;
}) {
  if (!active) return null;
  const phaseLabel = normalizeLiveFooterLabel(busyLabel);
  return (
    <div
      className="asst-live-turn-footer"
      data-testid="assistant-live-turn-footer"
      role="status"
      aria-live="polite"
    >
      <span className="asst-live-turn-indicator" aria-hidden="true" />
      <TraceShimmerText active={active} className="asst-live-turn-phase truncate">
        {phaseLabel}
      </TraceShimmerText>
      <span className="asst-exec-dot-sep" aria-hidden="true">·</span>
      <AssistantLiveElapsedClock active={active} startedAt={startedAt} />
    </div>
  );
});

/**
 * Unified compact execution viewport (`CompactTraceViewport`) rendered
 * inside AssistantBubble for live thinking + multi-step tool execution traces.
 *
 * Displays ONE unified collapsible header + 276px auto-following scrollable step stream +
 * always-visible live bottom phase/elapsed footer (no duplicate thinking/step chrome).
 */
export function AssistantTurnProgressPreview({
  item,
  isTurnActive,
  turnStartedAt,
  busyLabel,
  onOpenFile, traceScopeKey, traceSurface, quietDefault = false,
}: {
  item: AssistantItem;
  isTurnActive?: boolean;
  turnStartedAt?: number;
  busyLabel?: string | null;
  onOpenFile?: (target: string) => void; traceScopeKey?: string; traceSurface?: "assistant" | "collab_bot"; quietDefault?: boolean;
}) {
  const traceMode = resolveAssistantTraceRenderMode(useCompactTraceStyle(), { quietDefault });
  const effectiveActive = isTurnActive ?? resolveIsAssistantTurnActive(item);
  const hasThinking = Boolean(item.thinking?.trim() || hasInterleavedThinkingTraceSteps(item.traceSteps));
  const hasSteps = Boolean((item.traceSteps?.length ?? 0) > 0 || (item.steps?.length ?? 0) > 0);

  // Anchor turn start timestamp across draft updates (Relay advances `item.ts` per draft)
  const startedAtRef = useRef<{ id: string; ts: number } | null>(null);
  if (turnStartedAt && Number.isFinite(turnStartedAt) && turnStartedAt > 0) {
    startedAtRef.current = { id: item.id, ts: turnStartedAt };
  } else if (startedAtRef.current?.id !== item.id) {
    const totalTraceDurationMs = (item.traceSteps ?? []).reduce(
      (acc, s) => acc + (typeof s.durationMs === "number" && Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : 0),
      0,
    );
    const now = Date.now();
    const itemTs = typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts > 0 ? item.ts : now;
    const ts = totalTraceDurationMs > 0 ? Math.min(itemTs, now - totalTraceDurationMs) : itemTs;
    startedAtRef.current = { id: item.id, ts };
  }
  const startedAt = startedAtRef.current.ts;
  const row = useMemo(
    () =>
      buildAssistantActivityGroupRow(item, {
        isTurnActive: effectiveActive,
        busyLabel,
        startedAt,
        formatStep: formatCompactExecStep,
      }),
    [busyLabel, effectiveActive, item, startedAt],
  );

  const renderThinkingBody = useCallback(
    (text: string) => <RichMarkdown text={normalizeReasoningText(text)} streaming={effectiveActive} onOpenFile={onOpenFile} />,
    [effectiveActive, onOpenFile],
  );

  if (!hasThinking && !hasSteps) return null;

  return (
    <div className="asst-turn-progress-stack" data-testid={hasThinking ? "assistant-thinking-trace" : undefined}>
      <div className={`asst-exec-chain is-chatui${effectiveActive ? " is-running is-live" : ""}`} data-testid="assistant-exec-chain" data-turn-active={effectiveActive ? "1" : "0"}>
        <PocketTraceMotion active={effectiveActive}><CompactTraceViewport
          mode={traceMode} quietSummary={Boolean(quietDefault && traceMode === "t3")}
          row={row}
          groupActive={effectiveActive}
          turnStartedAt={startedAt}
          isVisible={true} traceScopeKey={traceScopeKey ?? "assistant"} traceSurface={traceSurface ?? "assistant"}
          onOpenFile={onOpenFile}
          renderThinkingBody={renderThinkingBody}
          headerBtnClassName="asst-exec-head"
          viewportClassName="asst-exec-steps"
        /></PocketTraceMotion>
      </div>
    </div>
  );
}

function openAssistantNoticeFile(rawTarget: string, linkedAgentKey?: string): void {
  if (linkedAgentKey) {
    const linked = allAgents(liveStore.get().agents).find((a) => a.key === linkedAgentKey);
    if (linked && openAgentFileTarget(linked, rawTarget)) return;
  }
  const parsed = parseFileTarget(rawTarget);
  if (!parsed) return;
  openFileTab("local", parsed.path, parsed.title, {
    absPath: parsed.absPath ?? parsed.path,
    line: parsed.line,
    endLine: parsed.endLine,
  });
}

export const AssistantMessages = memo(function AssistantMessages({
  items, turn, recoveries, busyLabel = null, traceScopeKey, traceSurface, onOpenAgent, onOpenConfig, onPrefillPrompt,
}: {
  items: readonly AssistantItem[]; recoveries?: DirectTurn["recoveries"]; turn: ReturnType<typeof resolveAssistantTurn>; busyLabel?: string | null; traceScopeKey?: string; traceSurface?: "assistant" | "collab_bot"; onOpenAgent: (key: string) => void; onOpenConfig?: () => void; onPrefillPrompt?: (prompt: string) => void;
}) {
  const toast = useToast();
  const saveTask = useCallback((title: string, notes?: string) => { void createTaskFromAssistantDurable(title, { notes }).then((r) => toast(r.message, r.isWarning)); }, [toast]);
  const reportError = useCallback((error: unknown) => toast(assistantActionError(error, "操作失败，请稍后再试"), true), [toast]);
  return <AssistantConversationRows items={items} recoveries={recoveries} clock={fmtClock} render={(item, promptTs) => {
    const isTurnActive = item === turn.owner;
    return <AssistantBubble item={item} isTurnActive={isTurnActive} turnStartedAt={isTurnActive ? turn.startedAt : promptTs}
      busyLabel={isTurnActive ? busyLabel : null} traceScopeKey={traceScopeKey} traceSurface={traceSurface} onOpenAgent={onOpenAgent} onOpenConfig={onOpenConfig}
      onSaveTask={saveTask} onError={reportError} onPrefillPrompt={onPrefillPrompt} />;
  }} />;
});

const AssistantProseBody = memo(function AssistantProseBody({
  text, streaming, streamKey, onOpenFile,
}: {
  text: string; streaming: boolean; streamKey: string; onOpenFile?: (target: string) => void;
}) {
  const safeText = useMemo(() => sanitizeAssistantBubbleText(text, { streaming }), [text, streaming]);
  const { displayedText, isAnimating } = useSmoothStreamText(safeText, streaming, { streamKey });
  const splitCacheRef = useRef<{ text: string; splitIndex: number; stable: string; tail: string }>({ text: "", splitIndex: 0, stable: "", tail: "" });
  const split = useMemo(() => {
    const src = firstReplyFrame(displayedText, safeText);
    const prev = splitCacheRef.current;
    if (prev.text === src) return prev;
    let next: { splitIndex: number; stable: string; tail: string };
    if (prev.splitIndex > 0 && src.length > prev.splitIndex && src.charCodeAt(prev.splitIndex) === 10 && src.startsWith(prev.stable)) {
      const sub = splitStableMarkdownPrefix(src, prev.splitIndex + 1);
      next = sub.splitIndex > prev.splitIndex ? sub : { splitIndex: prev.splitIndex, stable: prev.stable, tail: src.slice(prev.splitIndex + 1) };
    } else {
      next = splitStableMarkdownPrefix(src, 0);
    }
    const cached = { text: src, ...next };
    splitCacheRef.current = cached;
    return cached;
  }, [displayedText, safeText]);
  const showCaret = streaming || isAnimating;
  return (
    <div className={`t3-assistant-body asst-prose-body${showCaret ? " is-streaming" : ""}`} data-streaming={showCaret ? "true" : undefined}>
      <div className="asst-prose-stable">{split.stable ? <RichMarkdown text={split.stable} streaming={false} onOpenFile={onOpenFile} /> : null}</div>
      <div className="asst-prose-tail">
        {split.tail ? <RichMarkdown text={split.tail} streaming={showCaret} onOpenFile={onOpenFile} /> : null}
        {showCaret ? <span className="chat-stream-caret chat-stream-caret-block" aria-hidden="true" /> : null}
      </div>
    </div>
  );
});
const REPLY_COPY_FEEDBACK_MS = 1_600; // Match the success feedback in ChatTimeline and BotChatSurface.
export const AssistantBubble = memo(function AssistantBubble({
  item: rawItem, isTurnActive = false, turnStartedAt, busyLabel = null, traceScopeKey, traceSurface, onOpenAgent, onOpenConfig, onSaveTask, onError, onPrefillPrompt,
}: {
  item: AssistantItem; isTurnActive?: boolean; turnStartedAt?: number; busyLabel?: string | null; traceScopeKey?: string; traceSurface?: "assistant" | "collab_bot"; onOpenAgent: (key: string) => void; onOpenConfig?: () => void; onSaveTask?: (title: string, notes?: string) => void; onError: (error: unknown) => void; onPrefillPrompt?: (prompt: string) => void;
}) {
  const item = useMemo(() => {
    if (rawItem.role === "user") return rawItem;
    const clean = sanitizeAssistantBubbleText(rawItem.text || "", { streaming: Boolean(rawItem.streaming) });
    return clean === (rawItem.text ?? "") ? rawItem : { ...rawItem, text: clean };
  }, [rawItem]);
  const [working, setWorking] = useState<"confirm" | "cancel" | null>(null);
  const [actionDetailsOpen, setActionDetailsOpen] = useState(false);
  const [copyReceipt, setCopyReceipt] = useState<{ id: string } | null>(null);
  const copiedReply = copyReceipt?.id === item.id;
  const copySeq = useRef(0);
  useEffect(() => {
    if (!copyReceipt) return;
    const timer = window.setTimeout(() => setCopyReceipt(null), REPLY_COPY_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copyReceipt]);
  const handleCopyReply = useCallback(async () => {
    const clean = sanitizeAssistantBubbleText(item.text ?? "").trim();
    if (!clean) return;
    const request = ++copySeq.current, ok = await copyToClipboard(clean);
    if (request === copySeq.current) setCopyReceipt(ok ? { id: item.id } : null);
  }, [item.id, item.text]);
  const sourceAgent = item.notice?.agent ?? item.action?.agent;
  const handleOpenFile = useCallback((rawTarget: string) => openAssistantNoticeFile(rawTarget, sourceAgent), [sourceAgent]);
  const server = settingsStore.use((s) => s.server);
  const attachmentCacheEpoch = assistantAttachmentCacheStore.use((s) => s.epoch);
  const directImageItems = useMemo<InlineDirectImageItem[]>(() => {
    const imgs = (item.attachments ?? []).filter((a) => a.kind === "image");
    if (imgs.length === 0) return [];
    const token = getActiveToken(server);
    return imgs.map((att) => ({
      id: att.id, name: att.name, mime: att.mime, size: att.size, width: att.width, height: att.height,
      src: getCachedAssistantAttachmentUrl(att, server, token) ?? undefined,
      loadSrc: () => collabImageSource(att) ?? loadAssistantAttachmentBlobUrl(att, server, getActiveToken(server)),
      onEvictSrc: (failedSrc?: string) => evictAssistantAttachmentBlobUrl(att, server, failedSrc ? { expectedUrl: failedSrc, expectedEpoch: attachmentCacheEpoch } : { expectedEpoch: attachmentCacheEpoch }),
    }));
  }, [item.attachments, server, attachmentCacheEpoch]);
  const isUser = item.role === "user";
  const displayUserText = useMemo(
    () => (isUser ? stripRedundantChannelPrefix(item.text || "", item.origin) : sanitizeAssistantBubbleText(item.text || "", { streaming: Boolean(item.streaming) })),
    [isUser, item.origin, item.streaming, item.text],
  );
  const originMicroLabel = useMemo(
    () => formatOriginMicroIndicator(item.origin, isUser ? "user" : "assistant"),
    [isUser, item.origin],
  );
  if (item.action) {
    const a = item.action;
    const pending = a.state === "pending";
    const decide = async (d: "confirm" | "cancel") => {
      setWorking(d);
      try {
        await decideAssistantAction(a.id, d);
      } catch (e) {
        onError(e);
      } finally {
        setWorking(null);
      }
    };
    if (pending) {
      return (
        <div className="bubble-row assistant is-card" data-testid="assistant-action-pending">
          <PocketCard soft>
            <div className="stack" style={{ gap: 8 }}>
              <div style={{ fontWeight: 700 }}>{a.summary}</div>
              {a.said ? <div className="faint">你的原话：{a.said}</div> : null}
              <div className="between wrap" style={{ gap: 6, minWidth: 0, maxWidth: "100%" }}>
                <PocketBadge
                  tone="lav"
                  style={{
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                    maxWidth: "100%",
                    height: "auto",
                    lineHeight: 1.45,
                    padding: "4px 9px",
                    borderRadius: 10,
                    textAlign: "left",
                  }}
                >
                  {a.result || "等待确认"}
                </PocketBadge>
                <div className="row" style={{ gap: 6 }}>
                  <PocketButton size="sm" variant="ghost" disabled={Boolean(working)} onClick={() => void decide("cancel")}>取消</PocketButton>
                  <PocketButton size="sm" variant="primary" disabled={Boolean(working)} onClick={() => void decide("confirm")}>
                    <Check size={13} />
                    <span>确认执行</span>
                  </PocketButton>
                </div>
              </div>
              {a.agent ? (
                <button type="button" className="assistant-card-cta" onClick={() => onOpenAgent(a.agent!)}>
                  <span>查看目标 Agent</span>
                  <ChevronRight size={13} />
                </button>
              ) : null}
            </div>
          </PocketCard>
        </div>
      );
    }

    const settledStateLabelMap: Record<string, string> = { done: "已完成", running: "执行中", cancelled: "已取消", expired: "已作废", failed: "失败", outcome_unknown: "结果待确认" };
    const who = (a.agentName || a.agentTitle || "").trim();
    const compactSummary =
      a.kind === "send" && who
        ? a.state === "done"
          ? `已发给「${who}」`
          : a.state === "cancelled"
            ? `已取消发给「${who}」`
            : a.state === "failed"
              ? `发给「${who}」失败`
              : a.state === "outcome_unknown"
                ? `发给「${who}」结果待确认`
                : `发给「${who}」`
        : a.summary.replace(/\s+/g, " ").trim();
    const compactResult = (a.result ?? "").trim() || settledStateLabelMap[a.state] || a.state;
    const stateIcon =
      a.state === "failed" || a.state === "outcome_unknown" ? (
        <AlertTriangle size={13} />
      ) : a.state === "cancelled" || a.state === "expired" ? (
        <X size={13} />
      ) : (
        <Check size={13} />
      );
    return (
      <div
        className="bubble-row assistant is-card is-action-settled"
        data-testid="assistant-action-settled"
        data-action-state={a.state}
      >
        <PocketCard soft className="asst-action-settled-card">
          <div className="stack asst-action-settled-stack">
            <div className="asst-action-settled-row">
              <span className="asst-action-settled-main">
                <span className={`asst-action-settled-ic is-${a.state}`} aria-hidden="true">
                  {stateIcon}
                </span>
                <span className="asst-action-settled-summary truncate">{compactSummary}</span>
                <span className="asst-action-settled-sep" aria-hidden="true">·</span>
                <span className={`asst-action-settled-status truncate is-${a.state}`}>{compactResult}</span>
              </span>
              <span className="asst-action-settled-actions">
                {a.agent ? (
                  <button
                    type="button"
                    className="assistant-card-cta asst-action-settled-link"
                    onClick={() => onOpenAgent(a.agent!)}
                  >
                    <span>查看目标 Agent</span>
                    <ChevronRight size={12} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="asst-action-settled-toggle"
                  aria-expanded={actionDetailsOpen}
                  onClick={() => setActionDetailsOpen((v) => !v)}
                >
                  <span>{actionDetailsOpen ? "收起" : "详情"}</span>
                  {actionDetailsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>
              </span>
            </div>
            {actionDetailsOpen ? (
              <div className="asst-action-settled-details" data-testid="assistant-action-settled-details">
                <div className="asst-action-settled-detail-summary">{a.summary}</div>
                {a.text ? <div className="asst-action-settled-detail-text">{a.text}</div> : null}
                {a.said ? <div className="asst-action-settled-detail-said">你的原话：{a.said}</div> : null}
                {a.result ? <div className="asst-action-settled-detail-result">结果：{a.result}</div> : null}
              </div>
            ) : null}
          </div>
        </PocketCard>
      </div>
    );
  }

  if (item.notice) {
    const n = timelineNotice(item.triageTier !== undefined && item.notice.triageTier === undefined
      ? { ...item.notice, triageTier: item.triageTier }
      : item.notice);
    if (isInlineProseNotice(n)) {
      return (
        <AssistantInlineProseNotice notice={n} onOpenAgent={onOpenAgent} onOpenTask={() => openTasksTab()} onOpenFile={handleOpenFile} onAckIncident={(incidentKey) => ackAssistantIncident(incidentKey, "app")} onPrefillReply={onPrefillPrompt} />
      );
    }
    const vis = noticeBadgeVisual(n);
    return (
      <div className="bubble-row assistant is-card">
        <PocketCard soft>
          <div className="stack" style={{ gap: 6 }}>
            <div className="between" style={{ gap: 8, minWidth: 0 }}>
              <PocketBadge tone={vis.tone} pulse={vis.pulse} style={{ minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
                <span style={{ flexShrink: 0, display: "inline-flex" }}>{vis.icon}</span>
                <span className="truncate">{n.title}</span>
              </PocketBadge>
              <span className="faint num" style={{ flexShrink: 0 }}>{fmtClock(n.ts)}</span>
            </div>
            <div>{n.body}</div>
            {n.details ? <RichMarkdown text={n.details} onOpenFile={handleOpenFile} /> : null}
            {n.agent ? (
              <button type="button" className="assistant-card-cta" onClick={() => onOpenAgent(n.agent!)}>
                打开相关 Agent →
              </button>
            ) : n.taskId ? (
              <button type="button" className="assistant-card-cta" onClick={() => openTasksTab()}>
                查看关联任务 →
              </button>
            ) : null}
          </div>
        </PocketCard>
      </div>
    );
  }

  const activeTurn = !isUser && isTurnActive;
  const hasProgress = Boolean(
    !isUser &&
      (item.thinking?.trim() || (item.traceSteps?.length ?? 0) > 0 || (item.steps?.length ?? 0) > 0),
  );
  const hasText = Boolean(displayUserText.trim());
  const receiptOnly = isStopReceipt(item);
  const streamingText = activeTurn && Boolean(item.streaming) && hasText;
  const pluginSetupCard = !isUser ? readPluginSetupCard(item) : undefined;
  const hasVisibleBody = isUser ? hasText || directImageItems.length === 0 : hasText || Boolean(item.error);
  return (
    <div className={`bubble-row ${isUser ? "user" : "assistant"}${activeTurn ? " is-live-turn" : ""}`}>
      {!isUser ? (
        <AssistantTurnProgressPreview
          item={item}
          isTurnActive={activeTurn && !hasText}
          turnStartedAt={turnStartedAt}
          busyLabel={activeTurn ? busyLabel : null} traceScopeKey={traceScopeKey} traceSurface={traceSurface} quietDefault
          onOpenFile={handleOpenFile}
        />
      ) : null}
      {receiptOnly ? <span className="asst-stop-receipt" role="status">{STOP_RECEIPT_TEXT}</span> : hasVisibleBody ? (
        <div
          className={`bubble ${isUser ? "user" : "assistant"}${item.error ? " error" : ""}${!isUser && hasProgress ? " has-trace-above" : ""}`}
        >
          {isUser ? (
            <div style={{ whiteSpace: "pre-wrap" }}>{displayUserText}</div>
          ) : streamingText ? (
            <AssistantProseBody text={displayUserText} streaming={true} streamKey={`asst:${item.id}`} onOpenFile={handleOpenFile} />
          ) : (
            <div className="asst-prose-body"><RichMarkdown text={item.text || "本次回复未完成"} onOpenFile={handleOpenFile} /></div>
          )}
        </div>
      ) : null}
      {directImageItems.length > 0 ? (
        <InlineImageStrip targets={[]} directItems={directImageItems} cacheScope={`${server ?? ""}:${attachmentCacheEpoch}`} />
      ) : null}
      {item.attachments?.length ? (
        <AssistantMediaAttachments attachments={item.attachments} server={server} />
      ) : null}
      {isUser && item.error ? (
        <div className="asst-failed-user-bar" role="status" data-testid="assistant-failed-user-bar">
          <span className="asst-failed-user-hint">发送失败，消息未送达</span>
          <button type="button" className="asst-save-task-link" onClick={() => void retryFailedAssistantSend(item.id).catch(onError)}>重试</button>
          <button type="button" className="asst-save-task-link" onClick={() => dismissFailedAssistantSend(item.id)}>移除</button>
        </div>
      ) : null}
      {!isUser && item.connectorSetupCard ? <ConnectorSetupCard card={item.connectorSetupCard} onOpenSettings={onOpenConfig} /> : null}
      {pluginSetupCard ? <AssistantPluginSetupCard card={pluginSetupCard} onOpenDetails={() => openSettingsFrame("plugins", "plugins")} /> : null}
      {!isUser && item.incidentKey ? <AssistantInlineProjectProxyReceipt incidentKey={item.incidentKey} /> : null}
      {!isUser && (item.anchors?.length || item.collapsibleDetails?.length || item.actions?.length) ? (
        <AssistantInlineExtras
          anchors={item.anchors}
          collapsibleDetails={item.collapsibleDetails}
          actions={item.actions}
          summaryText={item.text}
          incidentKey={item.incidentKey}
          acknowledged={item.acknowledged}
          onOpenAgent={onOpenAgent}
          onOpenTask={() => openTasksTab()}
          onOpenFile={handleOpenFile}
          onAckIncident={(incidentKey) => ackAssistantIncident(incidentKey, "app")}
          onPrefillReply={onPrefillPrompt}
        />
      ) : null}
      {activeTurn ? (
        hasProgress || hasText || item.connectorSetupCard || pluginSetupCard ? null : (
          <AssistantLiveTurnFooter
            active={activeTurn}
            busyLabel={busyLabel}
            startedAt={turnStartedAt ?? item.ts}
          />
        )
      ) : (
        <div className={`asst-msg-meta${isUser ? " is-user" : ""}`}>
          {isUser && originMicroLabel ? (
            <>
              <AssistantOriginChip origin={item.origin} role="user" />
              <span className="asst-meta-sep" aria-hidden="true">·</span>
            </>
          ) : null}
          <span className="faint num" style={{ fontSize: fs(11) }}>{fmtClock(item.ts)}</span>
          {!isUser && originMicroLabel ? (
            <>
              <span className="asst-meta-sep" aria-hidden="true">·</span>
              <AssistantOriginChip origin={item.origin} role="assistant" />
            </>
          ) : null}
          {!isUser && !receiptOnly && hasText ? (
            <button
              type="button"
              className={`asst-save-task-link${copiedReply ? " is-copied" : ""}`}
              title={copiedReply ? "已复制回复" : "复制回复"}
              aria-label="复制回复"
              onClick={handleCopyReply}
            >
              {copiedReply ? <Check size={11} /> : <Copy size={11} />}
              <span>{copiedReply ? "已复制" : "复制"}</span>
            </button>
          ) : null}
          {!isUser && !receiptOnly && hasText && onSaveTask ? (
            <button
              type="button"
              className="asst-save-task-link"
              title="转存为任务"
              onClick={() => onSaveTask(item.text.split("\n")[0]!.slice(0, 64), item.text.slice(0, 200))}
            >
              <CalendarPlus size={11} />
              <span>记为任务</span>
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
});
