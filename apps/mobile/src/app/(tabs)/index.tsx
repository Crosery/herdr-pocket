import { firstReplyFrame } from "../../../../../packages/protocol/src/traceStage.ts";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentRef, type ComponentType, type ReactNode } from "react";
import { useOptionalQueryClient } from "../../lib/useOptionalQueryClient";
import { ActivityIndicator, AppState, FlatList, Image, Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, TextInput, useWindowDimensions, View, type FlatListProps, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import * as Linking from "expo-linking";
import Animated, { FadeIn } from "react-native-reanimated";
import { groupQuietBackgroundNotices, isAssistantChatItem, projectAssistantChat, parseTeaInviteLink, stripRedundantChannelPrefix, type Agent, type AssistantItem, type AssistantItemAttachment, type AssistantTraceStep, type Device, type QuietNoticeGroupEntry } from "@herdr-pocket/protocol";
import { Card, HarnessAvatar, IconTile, PageBackground, PocketToast, SendPill } from "../../components/ui";
import { MobileLightboxModal, type MobileLightboxItem } from "../../components/MobileLightboxModal";
import { CuteIcon } from "../../components/icons";
import { CompanionPickerSheet, MobileLivingCompanion } from "../../components/MobileLivingCompanion";
import { MobileCalendarTab } from "../../components/MobileCalendarTab";
import { MobileTeaHouseView } from "../../components/MobileTeaHouseView";
import { openAgent } from "../../components/agents";
import { MobileHomeQuickResumePill } from "../../components/MobileQuickSessionStrip";
import { buildMobileQuickSessions, pickHomeQuickResumeSession, type QuickSessionItem } from "../../lib/mobileQuickSessions";
import { createMobileCloseScope, getMobileSpaceClosingVersion, subscribeMobileSpaceClosing, type SpaceInfoLike } from "../../lib/mobileSpaceDelete";
import { useSyncedUiState } from "../../lib/uiStateSync";
import { mdStyles } from "../../components/chat";
import { Md } from "../../components/md";
import { MobileTextSelectModal } from "../../components/MobileTextSelectModal";
import { CallBar, CallScreen } from "../../components/CallScreen";
import { AgentLink, MobileInlineExtras, NoticeBubble, NoticeIcon, noticeLook } from "../../components/notice";
import { MobileAssistantActionCard } from "../../components/MobileAssistantActionCard";
import { MobileConnectorSetupCard } from "../../components/MobileConnectorSetupCard";
import { MobilePluginSetupCard, readMobilePluginSetupCard } from "../../components/MobilePluginSetupCard";
import { MobileInlineProjectProxyReceipt, MobileProjectOverviewStrip } from "../../components/MobileProjectBotProxyCard";
import { MobileQuietBackgroundNoticeGroup } from "../../components/MobileQuietBackgroundNoticeGroup";
import { createHeroScroll } from "../../lib/phoneHeroScroll";
import { hasMeaningfulLayoutHeightChange } from "../../lib/mobileScrollStability";
import { releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { resolveMobileExecHeaderIcon } from "../../lib/mobileTapPerf";
import { activeTraceEntry, assistantTraceHeading, shouldFollowTraceEnd } from "../../lib/mobileTraceAppearance";
import { AssistantTraceAction } from "../../components/AssistantTraceAction";
import { ExperimentalAssistantHub } from "../../components/experimental/ExperimentalAssistantHub";
import type { MobileAssistantPhoneSheetProps, MobilePhoneTabId } from "../../components/MobileAssistantPhoneSheet";
import { MobileDefaultHomeHeader } from "../../components/MobileDefaultHomeHeader";
import { MobileStandaloneMemoModal } from "../../components/MobileStandaloneMemoModal";
import { cancelPendingMobileMemoGraphReturn, consumeExplicitMobileMemoGraphReturn, registerMobileMemoGraphReturn, resolveMobileProjectSeatFingerprint, setPendingMobileMemoResume } from "../../lib/mobilePhoneMemoStore";
import { consumePendingMobilePhoneLaunch, subscribePendingMobilePhoneLaunch } from "../../components/MobileOnboardingPhoneCard";
import { MobileChannelOriginMicro } from "../../components/MobileChannelOriginMicro";
import { MobileAssistantMediaAttachments } from "../../components/MobileAssistantMediaAttachments";
import { formatMobileOriginMicroIndicator } from "../../lib/assistantInlineProse";
import { RemindersSheet } from "../../components/reminders";
import { PocketKeyboardAvoidingView } from "../../components/PocketKeyboardAvoidingView";
import { PocketButton } from "../../components/pocket";
import { useMobileBottomBoundary } from "../../lib/useMobileBottomBoundary";
import { useFocusEffect, useIsFocused, useLocalSearchParams, type Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import * as assistantMod from "../../lib/assistant";
import { clearAssistant, decideAction, getAssistantItemRenderKey, hydrateWarmAssistantSnapshot, loadAssistant, sendToAssistant, setAssistantWatching, stopAssistantTurn, useAssistant, useAssistantDraft } from "../../lib/assistant";
import * as assistantConfigMod from "../../lib/assistantConfig";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { isMobileProjectBotDeleted } from "../../lib/mobileDeletionTombstones";

/** Programmatic maintenance reset helper: clears thread & composer draft atomically (no manual header New Chat button). */
export async function resetMobileAssistantThreadAndDraft(): Promise<void> {
  await clearAssistant();
  useAssistantDraft.getState().clearDraft();
}
import {
  ASSISTANT_SEGMENTS,
  computeAlmaWelcomeLayout,
  formatAlmaTimePeriod,
  formatAlmaTodayDate,
  getVisibleAssistantSegments,
  resolveActiveAssistantSegment,
  summarizeTodayDigest,
  type AlmaTodayDigest,
  type AssistantSegment,
} from "../../lib/almaMobile";
import { useTeaHouse } from "../../lib/teaHouse";
import { normalizeMobileTeaInviteUrl } from "../../lib/teaHouseHelpers";
import {
  ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC,
  DEFAULT_MOBILE_LIVE_FOOTER_LABEL,
  MOBILE_COMPANION_MOOD_META,
  buildMobileInterleavedTraceTimeline,
  deriveMobileCompanionMood,
  extractCompanionConversationContext,
  formatMobileExecStepsSummary,
  formatMobileLiveElapsed,
  normalizeMobileLivePhaseLabel,
  normalizeMobileThinkingLabel,
  resolveAssistantDisplayName,
  resolveMobileAssistantTurnActive,
  type MobileCompanionMood,
} from "../../lib/mobileCompanion";
import { dismissCallMessage, startCall, useVoice } from "../../lib/voice";
import { allAgents, findAgent, useLive, useSettings } from "../../lib/store";
import { agentSpace, agentTitle, relTime } from "../../lib/format";
import { computeComposerBarMetrics, computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { isMockServer } from "../../lib/mockFlag";
import { pingNow } from "../../lib/relay";
import { loadToken } from "../../lib/auth";
import { canPickImages, pickImages, type Attachment } from "../../lib/attach";
import * as assistantAttachmentsMod from "../../lib/assistantAttachments";
import {
  MOBILE_ASSISTANT_MAX_IMAGES, addAssistantPictures, buildMobileAssistantImageSubmission,
  evictMobileAssistantAttachmentUri, getCachedMobileAssistantAttachmentUri, getMobileAssistantAttachmentCacheEpoch,
  loadMobileAssistantAttachmentUri, requestMobileMediaSignedUrl, subscribeMobileAssistantAttachmentCacheEpoch,
  toMobileAssistantLightboxItems,
} from "../../lib/assistantAttachments";
import {
  createLiveArrivalTracker,
  splitStableMarkdownPrefix,
  updateLiveArrivalTracker,
  useSmoothStreamText,
  type LiveArrivalItem,
} from "../../lib/smoothStream";
import {
  createChatScrollDragProps,
  createChatScrollFlowState,
  reduceChatMomentumBegin,
  reduceChatScrollBeginDrag,
  reduceChatScrollEndDrag,
  reduceChatScrollMetrics,
  reduceChatVisibilityHidden,
  resolveJumpToLatestAction,
  resolveSendScrollAction,
  shouldAutoFollowOnContentGrowth,
  type MobileChatScrollFlowState,
} from "../../lib/chatViewportAnchor";
import { bumpKeyboardShowSeq, useKeyboardState } from "../../lib/useKeyboardState";
import { countOnlineBlockedEffectiveAgents, countPendingAssistantActions } from "../../lib/experimentalRenderSelectors";
import { resolvePlatformTextSelectable } from "../../lib/mobileRenderStability";
import { usePalette } from "../../theme/theme";
import { useReducedMotionFlag } from "../../theme/pocketMotion";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space, type Palette } from "../../theme/tokens";
import { computeKeyboardCompanionProgress, isAssistantTailLive, shouldRenderBottomThinkingIndicator, type UiRect } from "../../lib/mobileMusePhysics";
import {
  buildMobileModelSwitchChoices,
  classifyMobileReplyOutcome,
  findRetrySourcePromptForAssistantItem,
  projectAscendingWithDateDividers,
  retryMainAssistantTurn,
  switchModelAndRetryMainAssistant,
  type MobileModelSwitchChoice,
  type MobileProjectedEntry,
} from "../../lib/mobileChatRecoveryAndDate";
import { MobileDateDivider, MobileFailedReplyCard, MobileSwitchModelRetrySheet } from "../../components/MobileChatRecoveryElements";
import { CalmWaitingBubble, ComposerSwipeDismissSurface, FeatheredStreamText, FloatingLiveStatusPill, SpringMessageActionBar } from "../../components/MobileMuseElements";

const TITLE = "助理";
const SUGGESTIONS = ["谁在等我？", "大家都在忙什么？", "最近谁跑完了，结果怎么样？", "帮我把明天上午 10 点的发版加到日历"];
const ASSISTANT_THINKING_FADE_MS = 140;
const ASSISTANT_FLATLIST_INITIAL_RENDER = 12;
const ASSISTANT_FLATLIST_BATCH_SIZE = 8;
const ASSISTANT_FLATLIST_WINDOW_SIZE = 7;
/**
 * Disabled (`undefined`) on the inverted assistant FlatList so native iOS/Android
 * `maintainVisibleContentPosition` never fights `scrollToOffset(0)` or pushes new turns
 * past the top edge. Natural bottom-anchored follow, drag-yield, and 「到最新」 jump
 * live in `chatViewportAnchor.ts` (aligned with `chat.tsx`).
 */
const ASSISTANT_MAINTAIN_VISIBLE_POS: FlatListProps<AssistantItem>["maintainVisibleContentPosition"] = undefined;
const ASSISTANT_JUMP_LATEST_PILL_HEIGHT = 32;
const ASSISTANT_JUMP_LATEST_PILL_PAD_X = 12;
const ASSISTANT_JUMP_LATEST_ICON_SIZE = 14;

/** Shared WeakMap cache so every assistant `Bubble` hits `md.tsx`'s compiled style/renderer cache 100%. */
const assistantMdStyleCache = new WeakMap<Palette, Map<number, ReturnType<typeof mdStyles>>>();

const AssistantRowGap = memo(function AssistantRowGap() {
  return <View style={{ height: space.md }} />;
});

/** Memoized completed-block Markdown leaf so active streaming never re-parses finished paragraphs. */
const StableAssistantMdBlock = memo(function StableAssistantMdBlock({
  text,
  styles,
}: {
  text: string;
  styles: ReturnType<typeof mdStyles>;
}) {
  return <Md style={styles}>{text}</Md>;
});

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}

type AssistantListEntry = MobileProjectedEntry<QuietNoticeGroupEntry<AssistantItem>>;
function getAssistantEntryTs(entry: QuietNoticeGroupEntry<AssistantItem>): number | undefined {
  return entry.kind === "quiet_group" ? entry.items[0]?.ts : entry.item.ts;
}

export default function AssistantScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const busy = useAssistant((s) => s.busy);
  const busyLabel = useAssistant((s) => s.busyLabel);
  const ready = useAssistant((s) => s.ready);
  const voice = useAssistant((s) => s.voice);
  const loaded = useAssistant((s) => s.loaded);
  const error = useAssistant((s) => s.error);
  const reminders = useAssistant((s) => s.reminders);
  const hasChatItems = useAssistant((s) => s.items.some(isAssistantChatItem));
  const teaHouseEnabled = useAssistant((s) => s.teaHouseEnabled);
  const pendingActionsCount = useAssistant((s) => countPendingAssistantActions(s.items));
  const baseAssistantMood = useAssistant((s) => {
    if (s.busy) return deriveMobileCompanionMood({ busy: true, busyLabel: s.busyLabel });
    const slice = extractCompanionConversationContext(s.items);
    return deriveMobileCompanionMood({
      busy: false,
      busyLabel: null,
      hasError: Boolean(s.error) || slice.hasError,
      lastConversationRole: slice.lastConversationRole,
      lastConversationText: slice.lastConversationText,
      lastNoticeText: slice.lastNoticeText,
    });
  });
  const teaUnread = useTeaHouse((s) => (teaHouseEnabled ? s.totalUnread : 0));
  const link = useLive((s) => s.link);
  const blockedAgentsCount = useLive((s) => countOnlineBlockedEffectiveAgents(s.agents, s.devices));
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const assistantCustomName = useSettings((s) => s.assistantCustomName);
  const call = useVoice((s) => s.status);
  const callMessage = useVoice((s) => s.message);

  const searchParams = useLocalSearchParams<{ segment?: string }>();
  const teaInviteParams = useLocalSearchParams<{ teaInvite?: string }>();
  const [rawSegment, setSegment] = useState<AssistantSegment>(() =>
    searchParams.segment === "calendar" || searchParams.segment === "today"
      ? searchParams.segment
      : searchParams.segment === "teahouse" && useAssistant.getState().teaHouseEnabled
        ? "teahouse"
        : "chat",
  );
  useEffect(() => {
    if (searchParams.segment === "calendar" || searchParams.segment === "today" || searchParams.segment === "chat") {
      setSegment(searchParams.segment);
    } else if (searchParams.segment === "teahouse" && teaHouseEnabled) {
      setSegment("teahouse");
    }
  }, [searchParams.segment, teaHouseEnabled]);

  // Immediate fallback to "chat" when Tea House is turned OFF while viewing "teahouse".
  useEffect(() => {
    if (!teaHouseEnabled && rawSegment === "teahouse") {
      setSegment("chat");
    }
  }, [teaHouseEnabled, rawSegment]);

  const segment = resolveActiveAssistantSegment(rawSegment, teaHouseEnabled);
  const visibleSegments = useMemo(() => teaHouseEnabled ? getVisibleAssistantSegments(true) : ASSISTANT_SEGMENTS, [teaHouseEnabled]);

  // Handle Tea House invite links (`teaInvite` param & deep links), delegating to the global deduped store flow.
  const handledInviteUrlsRef = useRef(new Set<string>());
  const routeIncomingTeaInvite = useCallback((rawUrl: string | null | undefined) => {
    if (!rawUrl) return;
    const normalized = normalizeMobileTeaInviteUrl(rawUrl);
    if (!normalized || handledInviteUrlsRef.current.has(normalized)) return;
    if (!parseTeaInviteLink(normalized)) return;
    handledInviteUrlsRef.current.add(normalized);
    const outcome = useTeaHouse.getState().receiveIncomingInviteUrl(normalized);
    if (outcome === "queued") {
      setSegment("teahouse");
    }
  }, []);

  useEffect(() => {
    if (teaInviteParams.teaInvite) {
      routeIncomingTeaInvite(teaInviteParams.teaInvite);
    }
  }, [teaInviteParams.teaInvite, routeIncomingTeaInvite]);

  useEffect(() => {
    let cancelled = false;
    void Linking.getInitialURL()
      .then((initialUrl) => {
        if (!cancelled && initialUrl) routeIncomingTeaInvite(initialUrl);
      })
      .catch(() => {});
    const sub = Linking.addEventListener("url", ({ url }) => {
      routeIncomingTeaInvite(url);
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [routeIncomingTeaInvite]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [sendScrollSeq, setSendScrollSeq] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [showReminders, setShowReminders] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [phoneSheetLaunch, setPhoneSheetLaunch] = useState<{ open: boolean; tab: MobilePhoneTabId; assistantId: string; memoId?: string; expectedGenerationUid?: string }>({ open: false, tab: "messages", assistantId: "main" });
  const [standaloneMemoOpen, setStandaloneMemoOpen] = useState(false);
  const [DefaultPhoneSheetComp, setDefaultPhoneSheetComp] = useState<ComponentType<MobileAssistantPhoneSheetProps> | null>(null);
  const { width: screenWidth } = useWindowDimensions();
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const focused = useIsFocused();
  const list = useRef<FlatList<AssistantListEntry>>(null);
  const atBottomRef = useRef(true);
  const [heroScroll] = useState(createHeroScroll);
  const { keyboardOpen: screenKeyboardOpen } = useKeyboardState();
  const prevScreenKbOpen = useRef(screenKeyboardOpen);

  useEffect(() => {
    const opened = screenKeyboardOpen && !prevScreenKbOpen.current;
    prevScreenKbOpen.current = screenKeyboardOpen;
    if (!opened || !atBottomRef.current) return;
    const raf = requestAnimationFrame(() => {
      if (atBottomRef.current) {
        list.current?.scrollToOffset({ offset: 0, animated: false });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [screenKeyboardOpen]);

  // Keep relative timestamps & reminder countdowns fresh while viewing Today / Calendar.
  useEffect(() => {
    if (segment === "chat" || segment === "teahouse") return;
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, [segment]);

  const inCall = call === "connecting" || call === "ready";
  // During a call the chat stays reachable: the call folds into a bar above the composer.
  const [callOpen, setCallOpen] = useState(true);
  const foldCall = useCallback(() => setCallOpen(false), []);

  // Hydrate cached warm snapshot on cold launch before WebSocket finishes handshaking.
  useEffect(() => {
    if (server && !isMockServer(server)) {
      void hydrateWarmAssistantSnapshot();
    }
  }, [server]);

  // Load when the connection or server changes.
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = `${link} ${server}`;
    if (loadedFor.current === key) return;
    loadedFor.current = key;
    if (link === "online" || isMockServer(server)) { void loadAssistant(); void loadMobileProjectBotOverview(); }
  }, [link, server]);

  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [chatScrolledUp, setChatScrolledUp] = useState(false);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => setAppActive(next === "active"));
    return () => sub.remove();
  }, []);

  const mainChatBodyVisible = Boolean(
    focused && appActive && !mobileUiV3 && segment === "chat" && !phoneSheetLaunch.open && !standaloneMemoOpen && !pickerOpen && !showReminders && !(inCall && callOpen) && !chatScrolledUp && loaded && hasChatItems,
  );
  useEffect(() => {
    setAssistantWatching(mainChatBodyVisible);
    return () => {
      setAssistantWatching(false);
    };
  }, [mainChatBodyVisible]);

  useFocusEffect(
    useCallback(() => {
      releaseAgentOpenGuard();
      setNow(Date.now());
      const ret = consumeExplicitMobileMemoGraphReturn({
        resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted),
      });
      if (ret) {
        setPendingMobileMemoResume(ret.assistantId, ret.memoId);
        if (ret.fromPhone) {
          setPhoneSheetLaunch({ open: true, tab: "memo", assistantId: ret.assistantId, expectedGenerationUid: ret.generationUid });
        } else {
          setStandaloneMemoOpen(true);
        }
      }
      return () => {
        Keyboard.dismiss();
      };
    }, []),
  );

  const needsYouCount = blockedAgentsCount + pendingActionsCount;
  const assistantName = useMemo(() => resolveAssistantDisplayName(assistantCustomName), [assistantCustomName]);

  /** Sends `raw` (and optional images) using an atomic scoped draft transaction + stable `clientMessageId`. */
  const send = useCallback(async (raw: string, pictures: readonly Attachment[] = []): Promise<boolean> => {
    const t = raw.trim();
    const stagedPics = pictures.length > 0 ? [...pictures] : [];
    const hasImages = stagedPics.length > 0;
    if ((!t && !hasImages) || sendingRef.current) return false;
    const textCheck = typeof assistantAttachmentsMod.validateAssistantUserText === "function"
      ? assistantAttachmentsMod.validateAssistantUserText(t)
      : { ok: true as const, text: t.trim() };
    if (!textCheck.ok) {
      setToast(textCheck.message);
      return false;
    }
    const submission = hasImages ? buildMobileAssistantImageSubmission(stagedPics) : null;
    if (!t && (!submission || submission.images.length === 0)) {
      setToast("所选图片格式暂不支持，请换一张 PNG/JPEG/WebP/GIF 图片");
      return false;
    }
    sendingRef.current = true;
    setSending(true);
    let rollbackOutcome: "restored_active" | "restored_dormant" | "edited" | null = null;
    const tx = useAssistantDraft.getState().beginSend(raw, stagedPics);
    try {
      const sendPromise = sendToAssistant(t, {
        ...(submission && submission.images.length > 0
          ? { images: submission.images, previewAttachments: submission.previewAttachments }
          : {}),
        clientMessageId: tx.clientMessageId,
        onFailedDelivery: () => {
          rollbackOutcome = useAssistantDraft.getState().restoreFailedSend({
            scopeKey: tx.scopeKey,
            clearedEditSeq: tx.clearedEditSeq,
            draft: raw,
            pictures: stagedPics,
            clientMessageId: tx.clientMessageId,
          });
          return rollbackOutcome === "edited" ? "retain" : "restored";
        },
      });
      setSendScrollSeq((prev) => prev + 1);
      await sendPromise;
      return true;
    } catch (e) {
      if (rollbackOutcome === null) {
        rollbackOutcome = useAssistantDraft.getState().restoreFailedSend({
          scopeKey: tx.scopeKey,
          clearedEditSeq: tx.clearedEditSeq,
          draft: raw,
          pictures: stagedPics,
          clientMessageId: tx.clientMessageId,
        });
      }
      if (rollbackOutcome !== "restored_dormant") {
        setToast((e as Error).message);
      }
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, []);

  const onRefreshDigest = useCallback(() => {
    setRefreshing(true);
    setNow(Date.now());
    pingNow();
    void loadAssistant().finally(() => {
      setTimeout(() => setRefreshing(false), 500);
    });
  }, []);

  const handleStopTurn = useCallback(() => {
    void stopAssistantTurn().catch((e) => {
      setToast((e as Error).message || "停止回复失败");
    });
  }, []);

  const handlePickSuggestion = useCallback((s: string) => { void send(s); }, [send]);
  const handleOpenPicker = useCallback(() => setPickerOpen(true), []);
  const handleDismissPicker = useCallback(() => setPickerOpen(false), []);
  const handleOpenDefaultPhone = useCallback((opts?: { tab?: MobilePhoneTabId; assistantId?: string }) => {
    Keyboard.dismiss();
    cancelPendingMobileMemoGraphReturn();
    setPhoneSheetLaunch({ open: true, tab: opts?.tab ?? "messages", assistantId: opts?.assistantId ?? "main" });
  }, []);
  const handleDismissDefaultPhone = useCallback(() => setPhoneSheetLaunch((prev) => ({ ...prev, open: false })), []);
  const handleOpenDefaultPlugins = useCallback(() => { Keyboard.dismiss(); router.push("/assistant-config/plugins?tab=plugins" as Href); }, []);
  const handleOpenDefaultMemories = useCallback(() => { Keyboard.dismiss(); setStandaloneMemoOpen(true); }, []);
  const handleSelectDefaultSegment = useCallback((nextSeg: AssistantSegment) => { Keyboard.dismiss(); setSegment(nextSeg); }, []);

  useEffect(() => {
    if (mobileUiV3 || !phoneSheetLaunch.open || DefaultPhoneSheetComp) return;
    let alive = true;
    void import("../../components/MobileAssistantPhoneSheet")
      .then((m) => { if (alive) setDefaultPhoneSheetComp(() => m.MobileAssistantPhoneSheet); })
      .catch(() => {});
    return () => { alive = false; };
  }, [mobileUiV3, phoneSheetLaunch.open, DefaultPhoneSheetComp]);

  useEffect(() => {
    if (mobileUiV3) return;
    const consumePending = () => {
      const req = consumePendingMobilePhoneLaunch();
      if (req) setPhoneSheetLaunch({ open: true, tab: req.tab, assistantId: req.assistantId ?? "main" });
    };
    consumePending();
    return subscribePendingMobilePhoneLaunch(consumePending);
  }, [mobileUiV3, focused]);
  const handleOpenV3Task = useCallback(() => setShowReminders(true), []);
  const handleExpandCall = useCallback(() => setCallOpen(true), []);
  const handlePrefillReply = useCallback((prompt: string) => useAssistantDraft.getState().setDraft(prompt), []);
  const call_ = useCallback(async () => {
    setCallOpen(true);
    const err = await startCall();
    if (err) setToast(err);
  }, []);
  const handleCallPress = useCallback(() => { void call_(); }, [call_]);
  const handleDismissToast = useCallback(() => {
    if (toast) setToast(null);
    else dismissCallMessage();
  }, [toast]);

  const online = link === "online" || isMockServer(server);
  const voiceAvailable = voice || isMockServer(server);
  const statusHint = inCall
    ? "通话中"
    : busy
      ? `${busyLabel && busyLabel !== "在想" ? busyLabel : "正在思考"}…`
      : !online
        ? "等待重连…"
        : loaded && !ready
          ? "尚未选择助理模型"
          : null;

  const asstBoundary = useMobileBottomBoundary({ tabBarMode: mobileUiV3 ? "floating" : "docked", keyboardConsumedByAncestor: false, active: focused, composerHeight: 68 });
  const asstRoomMdStyles = mdStyles(p, useSettings(s => s.textScale));
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const scrollBottomPad = mobileUiV3 ? asstBoundary.listBottomPadding : space.xxl;
  const currentMood = useMemo<MobileCompanionMood>(() => {
    if (busy || inCall) return deriveMobileCompanionMood({ busy: true, busyLabel });
    if (error) return "alert";
    if (baseAssistantMood === "idle" && needsYouCount > 0) return "alert";
    return baseAssistantMood;
  }, [baseAssistantMood, busy, busyLabel, error, inCall, needsYouCount]);

  const renderV3Companion = useCallback(
    (size: number) => <MobileLivingCompanion mood={currentMood} busy={busy || inCall} size={size} />,
    [busy, currentMood, inCall],
  );
  const renderV3KeyboardAvoiding = useCallback(
    (children: ReactNode) => <PocketKeyboardAvoidingView enabled={focused} style={{ flex: 1 }}>{children}</PocketKeyboardAvoidingView>,
    [focused],
  );
  const renderV3Markdown = useCallback(
    (mdText: string) => <Md style={asstRoomMdStyles}>{mdText}</Md>,
    [asstRoomMdStyles],
  );
  const renderV3ChatBody = useCallback(
    () => (
      <AssistantChatBody listRef={list} atBottomRef={atBottomRef} heroScroll={heroScroll} scopeKey={server ?? "default"} chatVisible={focused} sendScrollSeq={sendScrollSeq} loaded={loaded} busy={busy} busyLabel={busyLabel} voice={voiceAvailable} companionName={assistantName} mood={currentMood} padLeft={padLeft} padRight={padRight} onPickSuggestion={handlePickSuggestion} onOpenPicker={handleOpenPicker} onOpenTask={handleOpenV3Task} onPrefillReply={handlePrefillReply} onError={setToast} />
    ),
    [assistantName, busy, busyLabel, currentMood, focused, handleOpenPicker, handleOpenV3Task, handlePickSuggestion, handlePrefillReply, heroScroll, loaded, padLeft, padRight, sendScrollSeq, server, voiceAvailable],
  );
  const renderV3Composer = useCallback(
    () => (
      <>
        {inCall && !callOpen ? <CallBar name={assistantName} onExpand={handleExpandCall} /> : null}
        <AssistantComposerSlot companionName={assistantName} onSend={send} onStop={handleStopTurn} onCall={handleCallPress} onError={setToast} busy={busy} sending={sending} voice={voiceAvailable} inCall={inCall} />
      </>
    ),
    [assistantName, busy, callOpen, handleCallPress, handleExpandCall, handleStopTurn, inCall, send, sending, voiceAvailable],
  );

  if (mobileUiV3) {
    return (
      <PageBackground>
        <ExperimentalAssistantHub
          palette={p} assistantName={assistantName}
          online={online} coveredByCall={inCall && callOpen}
          busy={busy} busyLabel={busyLabel}
          onOpenPicker={handleOpenPicker}
          onPrefillReply={handlePrefillReply}
          onError={setToast}
          onSendFollowUp={send} heroScroll={heroScroll}
          renderCompanion={renderV3Companion}
          renderKeyboardAvoiding={renderV3KeyboardAvoiding}
          renderMarkdown={renderV3Markdown}
          renderChatBody={renderV3ChatBody}
          renderComposer={renderV3Composer}
        />
        {inCall && callOpen ? <CallScreen boundary={asstBoundary} name={assistantName} onMinimize={foldCall} /> : null}
        {pickerOpen ? <CompanionPickerSheet visible mood={currentMood} onDismiss={handleDismissPicker} /> : null}
        <PocketToast visible={!!toast || !!callMessage} message={toast ?? callMessage} tone={!toast && (callMessage === "挂断了" || callMessage === "通话结束了") ? "hangup" : "error"} bottom={asstBoundary.toastBottomOffset} onDismiss={handleDismissToast} />
      </PageBackground>
    );
  }

  return (
    <PageBackground>
      <MobileDefaultHomeHeader
        palette={p}
        assistantName={assistantName}
        segment={segment}
        visibleSegments={visibleSegments}
        loaded={loaded}
        hasChatItems={hasChatItems}
        busy={busy}
        windowWidth={screenWidth}
        topInset={insets.top}
        padLeft={padLeft}
        padRight={padRight}
        needsYouCount={needsYouCount}
        remindersCount={reminders.length}
        teaHouseEnabled={teaHouseEnabled}
        teaUnread={teaUnread}
        centerCompanion={(
          <AssistantHeaderCompanion
            baseMood={currentMood}
            busy={busy || inCall}
            busyLabel={busyLabel}
            blockedCount={needsYouCount}
            hasError={Boolean(error)}
            statusHint={statusHint}
            onPress={handleOpenPicker}
          />
        )}
        onSelectSegment={handleSelectDefaultSegment}
        onOpenPhone={() => handleOpenDefaultPhone()}
        onOpenPlugins={handleOpenDefaultPlugins}
        onOpenMemories={handleOpenDefaultMemories}
        onOpenReminders={() => setShowReminders(true)}
      />

      {segment === "teahouse" ? null : error ? (
        <Card flat style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.sm, padding: space.md, backgroundColor: p.errorContainer }}>
          <Text style={{ color: p.error, fontSize: 13.5 }}>{error}</Text>
        </Card>
      ) : !online ? (
        link === "offline" || link === "unauthorized" || loaded ? (
          <Card flat style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
            <Text style={{ color: p.muted, fontSize: 12.5, textAlign: "center" }}>等待重连中…</Text>
          </Card>
        ) : null
      ) : loaded && !ready && !isMockServer(server) ? (
        <Card flat style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.sm, padding: space.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
          <Text style={{ color: p.ink, fontSize: 13.5 }}>先选一个模型，就可以和助理聊了。</Text>
        </Card>
      ) : null}

      {segment === "today" ? (
        <AlmaTodayTabContainer
          reminders={reminders}
          now={now}
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={scrollBottomPad}
          refreshing={refreshing}
          companionName={assistantName}
          mood={currentMood}
          onRefresh={onRefreshDigest}
          onJumpChat={() => setSegment("chat")}
          onOpenAgents={() => router.navigate("/agents")}
        />
      ) : segment === "calendar" || segment === "routines" ? (
        <MobileCalendarTabContainer
          reminders={reminders}
          now={now}
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={scrollBottomPad}
          refreshing={refreshing}
          onRefresh={onRefreshDigest}
          onOpenRemindersSheet={() => setShowReminders(true)}
          onError={setToast}
        />
      ) : segment === "teahouse" && teaHouseEnabled ? (
        <MobileTeaHouseView
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={scrollBottomPad}
          onToast={setToast}
        />
      ) : null}

      <PocketKeyboardAvoidingView enabled={segment === "chat"} style={{ flex: 1, display: segment === "chat" ? "flex" : "none" }}>
        <HomeQuickResumeSlot palette={p} padLeft={padLeft} padRight={padRight} online={online && !error} />
        <ClassicProjectOverviewSlot palette={p} padLeft={padLeft} padRight={padRight} />
        <AssistantChatBody
          listRef={list}
          atBottomRef={atBottomRef}
          scopeKey={server ?? "default"}
          chatVisible={segment === "chat" && focused}
          sendScrollSeq={sendScrollSeq}
          loaded={loaded}
          busy={busy}
          busyLabel={busyLabel}
          voice={voiceAvailable}
          companionName={assistantName}
          mood={currentMood}
          padLeft={padLeft}
          padRight={padRight}
          onPickSuggestion={handlePickSuggestion}
          onOpenPicker={handleOpenPicker}
          onOpenTask={() => setSegment("routines")}
          onPrefillReply={handlePrefillReply}
          onScrolledUpChange={setChatScrolledUp}
          onError={setToast}
        />

        {inCall && !callOpen ? <CallBar name={assistantName} onExpand={handleExpandCall} /> : null}
        <AssistantComposerSlot
          companionName={assistantName}
          onSend={send}
          onStop={handleStopTurn}
          onCall={handleCallPress}
          onError={setToast}
          busy={busy}
          sending={sending}
          voice={voiceAvailable}
          inCall={inCall}
        />
      </PocketKeyboardAvoidingView>

      {inCall && callOpen ? <CallScreen boundary={asstBoundary} name={assistantName} onMinimize={foldCall} /> : null}

      {showReminders ? (
        <RemindersSheet visible reminders={reminders} name={assistantName} onEditInChat={handlePrefillReply} onDismiss={() => setShowReminders(false)} />
      ) : null}
      {pickerOpen ? (
        <CompanionPickerSheet visible mood={currentMood} onDismiss={handleDismissPicker} />
      ) : null}
      <MobileStandaloneMemoModal
        visible={standaloneMemoOpen}
        palette={p}
        assistantId="main"
        assistantName={assistantName}
        onDismiss={() => setStandaloneMemoOpen(false)}
        onOpenAdvancedMemories={(ctx) => {
          const aid = ctx?.assistantId || "main";
          const aname = ctx?.assistantName || (aid === "main" ? assistantName : undefined);
          registerMobileMemoGraphReturn({
            assistantId: aid,
            memoId: ctx?.memoId,
            fromPhone: false,
            seatFingerprint: resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted),
          });
          setStandaloneMemoOpen(false);
          const qs = new URLSearchParams({ fromMemo: "1", assistantId: aid, ...(aname ? { assistantName: aname } : {}) });
          router.push(`/assistant-config/memories?${qs.toString()}` as Href);
        }}
      />
      {DefaultPhoneSheetComp && phoneSheetLaunch.open ? (
        <DefaultPhoneSheetComp
          visible
          palette={p}
          assistantName={assistantName}
          initialTab={phoneSheetLaunch.tab}
          initialAssistantId={phoneSheetLaunch.assistantId}
          expectedGenerationUid={phoneSheetLaunch.expectedGenerationUid}
          onDismiss={handleDismissDefaultPhone}
          onOpenAdvancedMemories={(ctx) => {
            const aid = ctx?.assistantId || phoneSheetLaunch.assistantId || "main";
            const aname = ctx?.assistantName || (aid === "main" ? assistantName : undefined);
            registerMobileMemoGraphReturn({
              assistantId: aid,
              memoId: ctx?.memoId,
              fromPhone: true,
              generationUid: ctx?.generationUid,
              seatFingerprint: resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted),
            });
            handleDismissDefaultPhone();
            const qs = new URLSearchParams({ fromMemo: "1", assistantId: aid, ...(aname ? { assistantName: aname } : {}) });
            router.push(`/assistant-config/memories?${qs.toString()}` as Href);
          }}
        />
      ) : null}

      <PocketToast
        visible={!!toast || !!callMessage}
        message={toast ?? callMessage}
        tone={!toast && (callMessage === "挂断了" || callMessage === "通话结束了") ? "hangup" : "error"}
        bottom={asstBoundary.toastBottomOffset}
        onDismiss={handleDismissToast}
      />
    </PageBackground>
  );
}

const ClassicProjectOverviewSlot = memo(function ClassicProjectOverviewSlot({
  palette: p, padLeft, padRight,
}: { palette: Palette; padLeft: number; padRight: number }) {
  const items = useAssistant((s) => s.items);
  return <MobileProjectOverviewStrip palette={p} inlineItems={items} padLeft={padLeft} padRight={padRight} onEnterProject={() => router.navigate("/agents")} />;
});

/**
 * Isolated header companion slot that subscribes to `useAssistantDraft` so typing
 * live-reacts the companion mood WITHOUT re-rendering AssistantScreen or FlatList!
 */
const AssistantHeaderCompanion = memo(function AssistantHeaderCompanion({
  baseMood,
  busy,
  busyLabel,
  blockedCount,
  hasError,
  statusHint,
  onPress,
}: {
  baseMood: MobileCompanionMood;
  busy: boolean;
  busyLabel: string | null;
  blockedCount: number;
  hasError: boolean;
  statusHint: string | null;
  onPress: () => void;
}) {
  const p = usePalette();
  const draft = useAssistantDraft((s) => s.draft);
  const hasDraft = draft.trim().length > 0;
  const mood = useMemo(() => {
    if (!hasDraft) return baseMood;
    const slice = extractCompanionConversationContext(useAssistant.getState().items);
    return deriveMobileCompanionMood({
      busy,
      busyLabel,
      userTyping: true,
      draftText: draft,
      blockedCount,
      hasError: hasError || slice.hasError,
      lastConversationRole: slice.lastConversationRole,
      lastConversationText: slice.lastConversationText,
      lastNoticeText: slice.lastNoticeText,
    });
  }, [baseMood, blockedCount, busy, busyLabel, draft, hasDraft, hasError]);
  const moodLabel = MOBILE_COMPANION_MOOD_META[mood]?.label;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${TITLE}，${statusHint ?? moodLabel ?? "在线"}，点按切换助理形象`}
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => ({
        alignItems: "center",
        justifyContent: "center",
        padding: 3,
        borderRadius: radius.pill,
        backgroundColor: pressed ? p.surface2 : "transparent",
      })}
    >
      <MobileLivingCompanion
        mood={mood}
        busy={busy}
        isTyping={false}
        pauseWhenIdle={false}
        size={46}
      />
    </Pressable>
  );
});

const EMPTY_HOME_QUICK_KEYS: readonly string[] = [];

const HomeQuickResumeSlot = memo(function HomeQuickResumeSlot({
  palette: p,
  padLeft,
  padRight,
  online,
}: {
  palette: Palette;
  padLeft: number;
  padRight: number;
  online: boolean;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const recentAgentKeys = useSettings((s) => s.recentAgentKeys) ?? EMPTY_HOME_QUICK_KEYS;
  const pinnedAgentKeys = useSettings((s) => s.pinnedAgentKeys) ?? EMPTY_HOME_QUICK_KEYS;
  const showShells = useSettings((s) => s.showShells) ?? false;
  const remoteFocusAgentKey = useSyncedUiState((s) => s.pendingRemoteFocus?.selectedAgentKey ?? null);
  const qc = useOptionalQueryClient();
  const closeScope = useMemo(() => createMobileCloseScope("home", qc), [qc]);
  const closeVer = useSyncExternalStore(subscribeMobileSpaceClosing, getMobileSpaceClosingVersion, getMobileSpaceClosingVersion);
  const topSession = useMemo(() => {
    if (!online) return null;
    const list = buildMobileQuickSessions({
      agentsByHost,
      devices,
      recentAgentKeys,
      pinnedAgentKeys,
      remoteFocusAgentKey,
      showShells,
      getSpaces: (id) => qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", id])?.spaces,
      scopeToken: `${closeScope}:${closeVer}`,
    });
    return pickHomeQuickResumeSession(list);
  }, [agentsByHost, closeScope, closeVer, devices, online, pinnedAgentKeys, qc, recentAgentKeys, remoteFocusAgentKey, showShells]);
  const handleOpen = useCallback((item: QuickSessionItem) => {
    openAgent(item.key, item.agent.isShell ? "terminal" : "chat");
  }, []);
  return <MobileHomeQuickResumePill item={topSession} palette={p} padLeft={padLeft} padRight={padRight} onOpen={handleOpen} />;
});

/** Memoized chat FlatList so composer keystrokes or unrelated agent heartbeats NEVER re-render message rows. */
export function areAssistantChatBodyPropsEqual(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  return a.heroScroll === b.heroScroll && a.listRef === b.listRef && a.atBottomRef === b.atBottomRef && a.scopeKey === b.scopeKey && a.chatVisible === b.chatVisible && a.sendScrollSeq === b.sendScrollSeq && a.items === b.items && a.loaded === b.loaded && a.busy === b.busy && a.busyLabel === b.busyLabel && a.voice === b.voice && a.companionName === b.companionName && a.mood === b.mood && a.padLeft === b.padLeft && a.padRight === b.padRight && a.onPickSuggestion === b.onPickSuggestion && a.onOpenPicker === b.onOpenPicker && a.onPrefillReply === b.onPrefillReply && a.onError === b.onError && Boolean(a.onOpenTask) === Boolean(b.onOpenTask);
}
const AssistantChatBody = memo(function AssistantChatBody({
  listRef,
  atBottomRef,
  heroScroll,
  scopeKey,
  chatVisible,
  sendScrollSeq,
  items: itemsProp,
  loaded,
  busy,
  busyLabel,
  voice,
  companionName,
  mood,
  padLeft,
  padRight,
  onPickSuggestion,
  onOpenPicker,
  onOpenTask,
  onPrefillReply,
  onScrolledUpChange,
  onError,
}: {
  listRef: React.RefObject<FlatList<AssistantListEntry> | null>;
  atBottomRef: React.MutableRefObject<boolean>;
  heroScroll?: ReturnType<typeof createHeroScroll>;
  scopeKey: string;
  chatVisible: boolean;
  sendScrollSeq: number;
  items?: readonly AssistantItem[];
  loaded: boolean;
  busy: boolean;
  busyLabel: string | null;
  voice: boolean;
  companionName: string;
  mood: MobileCompanionMood;
  padLeft: number;
  padRight: number;
  onPickSuggestion: (s: string) => void;
  onOpenPicker: () => void;
  onOpenTask?: (taskId?: string) => void;
  onPrefillReply?: (prompt: string) => void;
  onScrolledUpChange?: (scrolledUp: boolean) => void;
  onError: (msg: string) => void;
}) {
  const storeItems = useAssistant((s) => s.items);
  // Only the chat view projects the legacy mixed cache. Phone, activity and
  // approval consumers retain the complete original snapshot.
  const items = useMemo(() => projectAssistantChat(itemsProp ?? storeItems), [itemsProp, storeItems]);
  const assistantConfig = assistantConfigMod.useAssistantConfig((s) => s.config);
  const currentAssistantModel = useAssistant((s) => s.model);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [retryingItemId, setRetryingItemId] = useState<string | null>(null);
  const [switchItemTarget, setSwitchItemTarget] = useState<{ itemId: string; promptText: string } | null>(null);
  const [loadingSwitchModels, setLoadingSwitchModels] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const onOpenTaskRef = useRef(onOpenTask);
  onOpenTaskRef.current = onOpenTask;
  const stableOnOpenTask = useCallback((taskId?: string) => onOpenTaskRef.current?.(taskId), []);
  const handleRetryItem = useCallback((itemId: string) => {
    const source = findRetrySourcePromptForAssistantItem(itemsRef.current, itemId);
    if (!source) { onError("未找到对应的原提问，请重新输入发送"); return; }
    setRetryingItemId(itemId);
    void retryMainAssistantTurn({
      targetItemId: itemId,
      promptText: source.promptText,
      attachments: source.attachments,
      hasAttachments: source.hasAttachments,
    })
      .then((res) => { if (!res.ok && !res.deduplicated) onError(res.message); })
      .finally(() => setRetryingItemId((cur) => (cur === itemId ? null : cur)));
  }, [onError]);
  const handleOpenSwitchModelItem = useCallback((itemId: string) => {
    const source = findRetrySourcePromptForAssistantItem(itemsRef.current, itemId);
    if (!source) { onError("未找到对应的原提问，请重新输入发送"); return; }
    if (source.hasAttachments) { onError("原消息包含图片或附件，暂不支持直接重试，请重新附带图片发送"); return; }
    setSwitchItemTarget({ itemId, promptText: source.promptText });
    if (!assistantConfigMod.useAssistantConfig.getState?.()?.config && assistantConfigMod.loadConfig) {
      setLoadingSwitchModels(true);
      void assistantConfigMod.loadConfig().finally(() => setLoadingSwitchModels(false));
    }
  }, [onError]);
  const switchModelChoices = useMemo(
    () => buildMobileModelSwitchChoices(assistantConfig, { currentModel: currentAssistantModel ?? assistantConfig?.models?.[0]?.model }),
    [assistantConfig, currentAssistantModel],
  );
  const handleSelectSwitchModel = useCallback((choice: MobileModelSwitchChoice) => {
    if (!switchItemTarget || choice.kind !== "cloud") return;
    const { itemId, promptText } = switchItemTarget;
    setSwitchingModel(true);
    setRetryingItemId(itemId);
    void switchModelAndRetryMainAssistant({
      targetItemId: itemId,
      promptText,
      choice,
      currentModels: assistantConfig?.models ?? [],
    })
      .then((res) => {
        setSwitchItemTarget(null);
        if (!res.ok && !res.deduplicated) onError(res.message);
      })
      .finally(() => {
        setSwitchingModel(false);
        setRetryingItemId((cur) => (cur === itemId ? null : cur));
      });
  }, [assistantConfig?.models, onError, switchItemTarget]);
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  const { width: viewportWidth, height: windowHeight } = useWindowDimensions();
  const [listViewportHeight, setListViewportHeight] = useState(0);
  const [arrivalTracker] = useState(() => createLiveArrivalTracker(scopeKey));
  const scrollFlowRef = useRef<MobileChatScrollFlowState>(createChatScrollFlowState());
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const lastHandledSendSeqRef = useRef(0);

  const syncScrollFlow = useCallback((next: MobileChatScrollFlowState) => {
    if (next === scrollFlowRef.current) return;
    scrollFlowRef.current = next;
    heroScroll?.update(next.scrollOffsetY);
    atBottomRef.current = next.stickToBottom;
    onScrolledUpChange?.(next.showJumpToLatest);
    setShowJumpToLatest((prev) => (prev === next.showJumpToLatest ? prev : next.showJumpToLatest));
  }, [atBottomRef, heroScroll, onScrolledUpChange]);

  const freshLiveIds = useMemo(() => {
    const trackerItems: LiveArrivalItem[] = items.map((it) => ({
      id: it.id,
      streamable: it.role === "assistant" && !it.error && !it.action && it.via !== "voice",
      ts: it.ts,
    }));
    const set = updateLiveArrivalTracker(arrivalTracker, {
      scopeKey,
      items: trackerItems,
      isWorking: busy,
      emptyReady: loaded,
      isVisible: chatVisible,
    });
    return set.size > 0 ? new Set(set) : null;
  }, [arrivalTracker, busy, chatVisible, items, loaded, scopeKey]);

  const tailItem = items.length > 0 ? items[items.length - 1]! : null;
  const streamingTailId = useMemo(
    () => (isAssistantTailLive(tailItem, busy) ? tailItem!.id : null),
    [busy, tailItem],
  );

  const data = useMemo(
    () => [...projectAscendingWithDateDividers(groupQuietBackgroundNotices(items), getAssistantEntryTs)].reverse(),
    [items],
  );
  const contentStyle = useMemo(
    () => ({
      paddingLeft: padLeft,
      paddingRight: padRight,
      paddingVertical: space.md,
      flexGrow: 1,
    }),
    [padLeft, padRight],
  );
  const floatingLiveSummary = useMemo(() => {
    if (!busy || !showJumpToLatest) return null;
    const activeSteps = tailItem?.role === "assistant" ? (tailItem.steps ?? []) : [];
    const activeTrace = tailItem?.role === "assistant" ? (tailItem.traceSteps ?? []) : [];
    const runningStep = activeTrace.find((s) => s.kind !== "thinking" && s.status === "running");
    if (runningStep) return { label: `正在执行 · ${runningStep.title}`, detail: busyLabel || undefined };
    if (activeTrace.length > 0 || activeSteps.length > 0) {
      return {
        label: formatMobileExecStepsSummary(activeSteps, { isTurnActive: true, busyLabel, totalCount: activeTrace.length || activeSteps.length }),
        detail: tailItem?.thinking?.trim().slice(0, 120) || undefined,
      };
    }
    return { label: normalizeMobileThinkingLabel(busyLabel), detail: undefined };
  }, [busy, busyLabel, showJumpToLatest, tailItem]);
  const showStandaloneThinking = shouldRenderBottomThinkingIndicator({
    isWorking: busy,
    tailRow: tailItem,
    hasFloatingStatusActive: Boolean(floatingLiveSummary),
  });
  const floatingReservedRects = useMemo<UiRect[]>(() => {
    const h = listViewportHeight > 0 ? listViewportHeight : Math.max(240, windowHeight - 200);
    return showJumpToLatest ? [{ x: Math.max(0, viewportWidth - padRight - 96), y: Math.max(0, h - ASSISTANT_JUMP_LATEST_PILL_HEIGHT - space.sm - 4), width: 96, height: ASSISTANT_JUMP_LATEST_PILL_HEIGHT + 8 }] : [];
  }, [listViewportHeight, padRight, showJumpToLatest, viewportWidth, windowHeight]);

  useEffect(() => {
    if (sendScrollSeq <= 0 || sendScrollSeq === lastHandledSendSeqRef.current) return;
    lastHandledSendSeqRef.current = sendScrollSeq;
    const action = resolveSendScrollAction(scrollFlowRef.current);
    syncScrollFlow(action.nextState);
    if (action.shouldScrollToBottom) {
      listRef.current?.scrollToOffset({ offset: 0, animated: action.animated });
    }
  }, [listRef, sendScrollSeq, syncScrollFlow]);

  useEffect(() => {
    syncScrollFlow(createChatScrollFlowState());
  }, [scopeKey, syncScrollFlow]);

  useEffect(() => {
    if (items.length === 0) syncScrollFlow(createChatScrollFlowState());
  }, [items.length, syncScrollFlow]);

  useEffect(() => {
    if (!chatVisible) syncScrollFlow(reduceChatVisibilityHidden(scrollFlowRef.current));
  }, [chatVisible, syncScrollFlow]);

  const handleListLayout = useCallback((e: LayoutChangeEvent) => {
    const nextHeight = e.nativeEvent.layout.height;
    if (hasMeaningfulLayoutHeightChange(scrollFlowRef.current.viewportHeight, nextHeight)) {
      setListViewportHeight(nextHeight);
      syncScrollFlow(reduceChatScrollMetrics(scrollFlowRef.current, { offsetY: scrollFlowRef.current.scrollOffsetY, viewportHeight: nextHeight }));
    }
  }, [syncScrollFlow]);

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      syncScrollFlow(
        reduceChatScrollMetrics(scrollFlowRef.current, {
          offsetY: contentOffset.y,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
        }),
      );
    },
    [syncScrollFlow],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const next = reduceChatScrollMetrics(scrollFlowRef.current, {
        offsetY: scrollFlowRef.current.scrollOffsetY,
        contentHeight: height,
      });
      syncScrollFlow(next);
      if (shouldAutoFollowOnContentGrowth(next)) {
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
      }
    },
    [listRef, syncScrollFlow],
  );

  const handleBeginDrag = useCallback(() => {
    syncScrollFlow(reduceChatScrollBeginDrag(scrollFlowRef.current));
  }, [syncScrollFlow]);

  const handleEndDragOrMomentum = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      syncScrollFlow(
        reduceChatScrollEndDrag(scrollFlowRef.current, {
          offsetY: contentOffset.y,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
        }),
      );
    },
    [syncScrollFlow],
  );

  const handleMomentumBegin = useCallback(() => {
    syncScrollFlow(reduceChatMomentumBegin(scrollFlowRef.current));
  }, [syncScrollFlow]);

  const scrollDragProps = useMemo(
    () =>
      createChatScrollDragProps<NativeSyntheticEvent<NativeScrollEvent>>({
        onBeginDrag: handleBeginDrag,
        onEndDrag: handleEndDragOrMomentum,
        onMomentumBegin: handleMomentumBegin,
        onMomentumEnd: handleEndDragOrMomentum,
      }),
    [handleBeginDrag, handleEndDragOrMomentum, handleMomentumBegin],
  );

  const handleJumpToLatest = useCallback(() => {
    const action = resolveJumpToLatestAction(scrollFlowRef.current);
    syncScrollFlow(action.nextState);
    listRef.current?.scrollToOffset({ offset: action.offset, animated: action.animated });
  }, [listRef, syncScrollFlow]);

  const renderSingleItem = useCallback(
    (it: AssistantItem) => {
      const renderKey = getAssistantItemRenderKey(it);
      const isTurnActive = Boolean(streamingTailId && it.id === streamingTailId);
      return (
        <Bubble item={it} streaming={isTurnActive} busyLabel={isTurnActive ? busyLabel : null} freshLive={Boolean(freshLiveIds?.has(it.id))} streamKey={`${scopeKey}:${renderKey}`} retrying={retryingItemId === it.id} onRetryItem={handleRetryItem} onSwitchModelRetryItem={handleOpenSwitchModelItem} onOpenTask={onOpenTask ? stableOnOpenTask : undefined} onPrefillReply={onPrefillReply} onError={onError} />
      );
    },
    [busyLabel, freshLiveIds, handleOpenSwitchModelItem, handleRetryItem, onError, Boolean(onOpenTask), onPrefillReply, retryingItemId, scopeKey, stableOnOpenTask, streamingTailId],
  );
  const renderItem = useCallback(
    ({ item }: { item: AssistantListEntry }) =>
      item.kind === "date_divider" ? (
        <MobileDateDivider label={item.label} palette={p} testID={`mobile-assistant-date-${item.dayKey}`} />
      ) : item.item.kind === "quiet_group" ? (
        <MobileQuietBackgroundNoticeGroup items={item.item.items} palette={p} renderItem={renderSingleItem} />
      ) : (
        renderSingleItem(item.item.item)
      ),
    [p, renderSingleItem],
  );
  const keyExtractor = useCallback(
    (item: AssistantListEntry) =>
      item.kind === "date_divider"
        ? item.key
        : item.item.kind === "quiet_group"
          ? item.item.key
          : getAssistantItemRenderKey(item.item.item),
    [],
  );
  const headerNode = useMemo(
    () => (showStandaloneThinking ? <Thinking label={busyLabel} name={companionName} /> : undefined),
    [busyLabel, companionName, showStandaloneThinking],
  );

  if (!loaded && !data.length && !busy) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.lg }}>
        <ActivityIndicator size="small" color={p.muted} />
        <Text style={{ color: p.muted, fontSize: 13 }}>正在加载对话…</Text>
      </View>
    );
  }

  if (loaded && !data.length && !busy) {
    return <Welcome onPick={onPickSuggestion} onOpenPicker={heroScroll ? undefined : onOpenPicker} voice={voice} name={companionName} mood={mood} />;
  }

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        ref={listRef}
        data={data}
        inverted
        keyExtractor={keyExtractor}
        ItemSeparatorComponent={AssistantRowGap}
        maintainVisibleContentPosition={ASSISTANT_MAINTAIN_VISIBLE_POS}
        initialNumToRender={ASSISTANT_FLATLIST_INITIAL_RENDER}
        maxToRenderPerBatch={ASSISTANT_FLATLIST_BATCH_SIZE}
        windowSize={ASSISTANT_FLATLIST_WINDOW_SIZE}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={contentStyle}
        renderItem={renderItem}
        ListHeaderComponent={headerNode}
        onLayout={handleListLayout}
        onContentSizeChange={handleContentSizeChange}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        removeClippedSubviews={false}
        {...scrollDragProps}
      />
      <FloatingLiveStatusPill
        visible={Boolean(floatingLiveSummary)}
        label={floatingLiveSummary?.label ?? ""}
        detail={floatingLiveSummary?.detail}
        viewportWidth={viewportWidth}
        viewportHeight={listViewportHeight > 0 ? listViewportHeight : Math.max(240, windowHeight - 200)}
        preferredAnchor="top"
        reservedRects={floatingReservedRects}
        palette={p}
        reducedMotion={reducedMotion}
        onPress={handleJumpToLatest}
      />
      {showJumpToLatest ? (
        <Pressable accessibilityRole="button" accessibilityLabel="到最新" onPress={handleJumpToLatest} hitSlop={6} style={({ pressed }) => ({ position: "absolute", right: padRight, bottom: space.sm, height: ASSISTANT_JUMP_LATEST_PILL_HEIGHT, paddingHorizontal: ASSISTANT_JUMP_LATEST_PILL_PAD_X, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.divider, shadowColor: p.shadow, shadowOpacity: p.dark ? 0.22 : 0.08, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: p.dark ? 0 : 2 })}>
          <MaterialCommunityIcons name="arrow-down" size={ASSISTANT_JUMP_LATEST_ICON_SIZE} color={p.ink} />
          <Text style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>到最新</Text>
        </Pressable>
      ) : null}
      <MobileSwitchModelRetrySheet
        visible={switchItemTarget !== null}
        palette={p}
        choices={switchModelChoices}
        loading={loadingSwitchModels}
        submitting={switchingModel}
        onSelect={handleSelectSwitchModel}
        onOpenSettings={() => { setSwitchItemTarget(null); router.push("/assistant-config/models" as Href); }}
        onDismiss={() => setSwitchItemTarget(null)}
      />
    </View>
  );
}, areAssistantChatBodyPropsEqual);

/** Isolated composer container reading `useAssistantDraft` so typing or picking images NEVER re-renders AssistantScreen or FlatList. */
const AssistantComposerSlot = memo(function AssistantComposerSlot({
  companionName,
  onSend,
  onStop,
  onCall,
  onError,
  busy,
  sending,
  voice,
  inCall,
}: {
  companionName: string;
  onSend: (raw: string, pictures?: readonly Attachment[]) => Promise<boolean>;
  onStop: () => void;
  onCall: () => void;
  onError: (msg: string) => void;
  busy: boolean;
  sending: boolean;
  voice: boolean;
  inCall: boolean;
}) {
  const draft = useAssistantDraft((s) => s.draft);
  const setDraft = useAssistantDraft((s) => s.setDraft);
  const pictures = useAssistantDraft((s) => s.pictures);
  const setPictures = useAssistantDraft((s) => s.setPictures);
  const [picking, setPicking] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);

  const handleAttach = useCallback(async () => {
    if (!canPickImages()) {
      onError("这个版本的 App 还不能选图片，更新 App 后再试");
      return;
    }
    const room = MOBILE_ASSISTANT_MAX_IMAGES - useAssistantDraft.getState().pictures.length;
    if (room <= 0) {
      onError(`一次最多发 ${MOBILE_ASSISTANT_MAX_IMAGES} 张图片`);
      return;
    }
    setPicking(true);
    try {
      const picked = await pickImages(room);
      if (!picked.length) return;
      let note: string | undefined;
      setPictures((cur) => {
        const res = addAssistantPictures(cur, picked);
        note = res.note;
        return res.list;
      });
      if (note) onError(note);
    } catch (e) {
      onError(`图片没读出来：${(e as Error).message}`);
    } finally {
      setPicking(false);
    }
  }, [onError, setPictures]);

  const handleRemovePicture = useCallback(
    (id: string) => {
      setPictures((cur) => cur.filter((x) => x.id !== id));
    },
    [setPictures],
  );

  const lightboxItems = useMemo<MobileLightboxItem[]>(
    () =>
      pictures.map((pic) => ({
        id: pic.id,
        name: pic.name,
        uri: `data:${pic.mime};base64,${pic.data}`,
        mime: pic.mime,
        sizeBytes: pic.bytes,
      })),
    [pictures],
  );

  return (
    <>
      <Composer
        name={companionName}
        value={draft}
        pictures={pictures}
        picking={picking}
        canAttach={canPickImages()}
        onChangeText={setDraft}
        onAttach={() => void handleAttach()}
        onRemovePicture={handleRemovePicture}
        onPreviewPicture={setPreviewIdx}
        onSend={(raw) => onSend(raw, pictures)}
        onStop={onStop}
        onCall={onCall}
        busy={busy}
        sending={sending}
        voice={voice}
        inCall={inCall}
      />
      <MobileLightboxModal
        visible={previewIdx !== null && lightboxItems.length > 0}
        items={lightboxItems}
        index={previewIdx ?? 0}
        onIndexChange={setPreviewIdx}
        onClose={() => setPreviewIdx(null)}
      />
    </>
  );
});

/** Mounts `useLive.agents` + `summarizeTodayDigest` ONLY while the `今日` segment is visible. */
function AlmaTodayTabContainer({
  reminders,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  companionName,
  mood,
  onRefresh,
  onJumpChat,
  onOpenAgents,
}: {
  reminders: readonly import("@herdr-pocket/protocol").Reminder[];
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  companionName: string;
  mood: MobileCompanionMood;
  onRefresh: () => void;
  onJumpChat: () => void;
  onOpenAgents: () => void;
}) {
  const items = useAssistant((s) => s.items);
  const devices = useLive((s) => s.devices);
  const agentsMap = useLive((s) => s.agents);
  const allAgentList = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const digest = useMemo(
    () => summarizeTodayDigest({ agents: allAgentList, devices, items, reminders }),
    [allAgentList, devices, items, reminders],
  );
  return (
    <AlmaTodayView
      digest={digest}
      devices={devices}
      now={now}
      padLeft={padLeft}
      padRight={padRight}
      bottomPad={scrollBottomPadSafe(bottomPad)}
      refreshing={refreshing}
      companionName={companionName}
      mood={mood}
      onRefresh={onRefresh}
      onJumpChat={onJumpChat}
      onOpenAgents={onOpenAgents}
    />
  );
}

function scrollBottomPadSafe(bottomPad: number): number {
  return Number.isFinite(bottomPad) && bottomPad > 0 ? bottomPad : space.xxl;
}

/** Mounts `agentByKey` lookup ONLY while the `日历` segment is visible. */
function MobileCalendarTabContainer({
  reminders,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  onRefresh,
  onOpenRemindersSheet,
  onError,
}: {
  reminders: import("@herdr-pocket/protocol").Reminder[];
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenRemindersSheet: () => void;
  onError: (msg: string) => void;
}) {
  const devices = useLive((s) => s.devices);
  const agentsMap = useLive((s) => s.agents);
  const agentByKey = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const list of Object.values(agentsMap)) {
      for (const a of list) m.set(a.key, a);
    }
    return m;
  }, [agentsMap]);
  return (
    <MobileCalendarTab
      reminders={reminders}
      agentByKey={agentByKey}
      devices={devices}
      now={now}
      padLeft={padLeft}
      padRight={padRight}
      bottomPad={bottomPad}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onOpenRemindersSheet={onOpenRemindersSheet}
      onError={onError}
    />
  );
}

/**
 * `今日` (Today) daily digest:
 * Date headline + concise summary counts + grouped hairline sections
 * (`需要你`, `进行中`, `今日完成`, `动态播报`, collapsible quiet footer).
 */
function AlmaTodayView({
  digest,
  devices,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  companionName,
  mood,
  onRefresh,
  onJumpChat,
  onOpenAgents,
}: {
  digest: AlmaTodayDigest;
  devices: Record<string, Device>;
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  companionName: string;
  mood: MobileCompanionMood;
  onRefresh: () => void;
  onJumpChat: () => void;
  onOpenAgents: () => void;
}) {
  const p = usePalette();
  const [quietOpen, setQuietOpen] = useState(false);
  const { dateLabel } = formatAlmaTodayDate(now);
  const hasAnything =
    digest.counts.needsYou > 0 ||
    digest.workingAgents.length > 0 ||
    digest.doneAgents.length > 0 ||
    digest.notices.length > 0 ||
    digest.quietAgents.length > 0;

  return (
    <ScrollView
      style={{ flex: 1 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
      contentContainerStyle={{
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingTop: space.lg,
        paddingBottom: bottomPad,
        gap: space.lg,
      }}
    >
      {/* Calendar headline + summary counts */}
      <View style={{ gap: 4 }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 26, lineHeight: 32, letterSpacing: -0.4, color: p.ink }}>
          {dateLabel}
        </Text>
        <Text style={{ fontFamily: fonts.body, fontSize: 13.5, color: p.muted }}>
          {digest.summaryLine}
        </Text>
      </View>

      {!hasAnything ? (
        <View
          style={{
            alignItems: "center",
            paddingVertical: space.xxl,
            paddingHorizontal: space.lg,
            gap: space.md,
            borderRadius: radius.md,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <MobileLivingCompanion mood={mood} size={64} staticOnly />
          <View style={{ alignItems: "center", gap: 4 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>今日暂无 Agent 动态</Text>
            <Text style={{ color: p.muted, fontSize: 13.5, textAlign: "center", lineHeight: 20 }}>
              连上电脑并启动 Agent 后，需要审批、正在推进和刚完成的任务都会汇总在这里。
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <PocketButton size="sm" variant="primary" onPress={onOpenAgents}>
              查看 Agents
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={onJumpChat}>
              问问{companionName}
            </PocketButton>
          </View>
        </View>
      ) : (
        <>
          {/* Section 1: Needs You (pending actions + blocked agents) */}
          {digest.counts.needsYou > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>需要你</Text>
                <View style={{ minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: p.almaDotBlocked, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: "#FFFFFF" }}>{digest.counts.needsYou}</Text>
                </View>
              </View>
              <View style={{ backgroundColor: p.surface, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, overflow: "hidden" }}>
                {digest.pendingActions.map((item, idx) => (
                  <Pressable key={item.id} accessibilityRole="button" onPress={onJumpChat} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                    <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, alignItems: "center", justifyContent: "center" }}>
                      <MaterialCommunityIcons name="hand-back-right-outline" size={17} color={p.almaDotBlocked} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{item.action?.summary || "等待确认的操作"}</Text>
                      <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{item.action?.deviceName ? `${item.action.deviceName} · ` : ""}点按回对话确认执行</Text>
                    </View>
                    <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.almaBlockedText }}>去确认</Text>
                      <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                    </View>
                  </Pressable>
                ))}
                {digest.blockedAgents.map((agent, idx) => {
                  const rowIdx = idx + digest.pendingActions.length;
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable key={agent.key} accessibilityRole="button" onPress={() => openAgent(agent.key)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: rowIdx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{agentTitle(agent)}</Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{meta || agent.harness}</Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.almaDotBlocked }} />
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.almaBlockedText }}>等你处理</Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 2: Working */}
          {digest.workingAgents.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>进行中</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.workingAgents.length}</Text>
              </View>
              <View style={{ backgroundColor: p.surface, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, overflow: "hidden" }}>
                {digest.workingAgents.map((agent, idx) => {
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable key={agent.key} accessibilityRole="button" onPress={() => openAgent(agent.key)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 12, borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth, borderTopColor: p.divider, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{agentTitle(agent)}</Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>{meta || agent.harness}</Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.almaDotWorking }} />
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{relTime(agent.statusSince ?? agent.updatedAt, now)}</Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 3: Settled / Done today (monochrome check — zero green dot) */}
          {digest.doneAgents.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>今日完成</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.doneAgents.length}</Text>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.doneAgents.map((agent, idx) => {
                  const meta = [agentSpace(agent), devices[agent.deviceId]?.name].filter(Boolean).join(" · ");
                  return (
                    <Pressable
                      key={agent.key}
                      accessibilityRole="button"
                      onPress={() => openAgent(agent.key)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                          {agentTitle(agent)}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                          {meta || agent.harness}
                        </Text>
                      </View>
                      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <MaterialCommunityIcons name="check" size={14} color={p.muted} />
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                          {relTime(agent.statusSince ?? agent.updatedAt, now)}
                        </Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Section 4: Recent proactive notices */}
          {digest.notices.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>动态播报</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{digest.notices.length}</Text>
              </View>
              <View
                style={{
                  backgroundColor: p.surface,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  overflow: "hidden",
                }}
              >
                {digest.notices.slice(0, 8).map((item, idx) => {
                  const n = item.notice!;
                  const look = noticeLook(n, p);
                  const linkedAgent = n.agent ? findAgent(n.agent) : undefined;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      onPress={() => {
                        if (linkedAgent) openAgent(linkedAgent.key);
                        else onJumpChat();
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 11,
                        paddingHorizontal: 13,
                        paddingVertical: 12,
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        backgroundColor: pressed ? p.surface2 : "transparent",
                      })}
                    >
                      <View
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: 16,
                          backgroundColor: look.bg,
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: 1,
                        }}
                      >
                        <NoticeIcon look={look} size={15} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                            {n.title}
                          </Text>
                          <Text style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                            {formatAlmaTimePeriod(item.ts, now)} {clock(item.ts)}
                          </Text>
                        </View>
                        {n.body ? (
                          <Text numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                            {n.body}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Collapsible quiet footer (idle / offline agents) */}
          {digest.quietAgents.length > 0 ? (
            <View
              style={{
                backgroundColor: p.surface2,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: quietOpen }}
                onPress={() => setQuietOpen((v) => !v)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  backgroundColor: pressed ? p.surface3 : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <MaterialCommunityIcons name="sleep" size={16} color={p.faint} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
                    另外 {digest.quietAgents.length} 个暂无新动态
                  </Text>
                </View>
                <MaterialCommunityIcons name={quietOpen ? "chevron-up" : "chevron-down"} size={18} color={p.faint} />
              </Pressable>
              {quietOpen
                ? digest.quietAgents.map((agent) => {
                    const online = Boolean(devices[agent.deviceId]?.online);
                    return (
                      <Pressable
                        key={agent.key}
                        accessibilityRole="button"
                        onPress={() => openAgent(agent.key)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 10,
                          paddingHorizontal: 14,
                          paddingVertical: 10,
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: p.divider,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          opacity: online ? 0.9 : 0.65,
                        })}
                      >
                        <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!online} size={28} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>
                            {agentTitle(agent)}
                          </Text>
                          <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint }}>
                            {[agentSpace(agent), devices[agent.deviceId]?.name, online ? agentStatusLabel(agent) : "离线"].filter(Boolean).join(" · ")}
                          </Text>
                        </View>
                        <MaterialCommunityIcons name="chevron-right" size={15} color={p.faint} />
                      </Pressable>
                    );
                  })
                : null}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

function Welcome({
  onPick,
  onOpenPicker,
  voice,
  name,
  mood,
}: {
  onPick: (s: string) => void;
  onOpenPicker?: () => void;
  voice: boolean;
  name: string;
  mood: MobileCompanionMood;
}) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const layout = computeAlmaWelcomeLayout(width, height);
  return (
    <ScrollView
      style={{ flex: 1, overflow: "hidden" }}
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: layout.justify,
        paddingTop: layout.paddingTop,
        paddingBottom: layout.paddingBottom,
        paddingHorizontal: space.lg,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      showsVerticalScrollIndicator={false}
      bounces={false}
    >
      <Pressable
        accessible={false}
        onPress={Keyboard.dismiss}
        style={{ width: "100%", alignItems: "center", gap: layout.gap }}
      >
        {onOpenPicker ? <MobileLivingCompanion mood={mood} size={layout.avatarSize} pauseWhenIdle={false} onPress={onOpenPicker} /> : null}
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: layout.titleSize, color: p.ink, letterSpacing: -0.2 }}>我是{name}</Text>
        <Text style={{ color: p.muted, textAlign: "center", lineHeight: 20, paddingHorizontal: layout.compact ? space.xs : space.lg, fontSize: layout.compact ? 13.5 : 14 }}>
          你所有电脑上的 Agent 和日程我都盯着。问我谁在等你、谁跑完了，或者让我帮你排期{voice ? "；按麦克风可以直接说话" : ""}。
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, paddingTop: layout.compact ? 4 : space.sm }}>
          {SUGGESTIONS.map((s) => (
            <Pressable
              key={s}
              accessibilityRole="button"
              onPress={() => onPick(s)}
              style={({ pressed }) => ({
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <Text style={{ color: p.ink, fontSize: 13.5, fontFamily: fonts.bodySemi }}>{s}</Text>
            </Pressable>
          ))}
        </View>
      </Pressable>
    </ScrollView>
  );
}

/** Borderless living thinking indicator matching Desktop `AssistantThinkingOrb.tsx` 1-to-1. */
function Thinking({ label, name }: { label: string | null; name: string }) {
  return <MobileAssistantThinkingOrb label={label} name={name} />;
}

/**
 * Clean borderless living thinking indicator (zero outer ring/glow, zero bouncing dots, zero text breathing):
 * - Left: 32px constant-box `MobileLivingCompanion` locked to `mood="thinking"` (never swaps clip mid-turn).
 * - Middle: Single factual status phrase (`正在思考` or real phase label) on a constant baseline.
 * - Right: Subtle monospace elapsed seconds shown after `ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC` (3s),
 *   ticking only while focused and active.
 */
const MobileAssistantThinkingOrb = memo(function MobileAssistantThinkingOrb({
  label,
  name,
}: {
  label: string | null;
  name: string;
}) {
  const p = usePalette();
  const isFocused = useIsFocused();
  const phrase = normalizeMobileThinkingLabel(label);
  const startedAtRef = useRef<{ phrase: string; startedAt: number }>({ phrase, startedAt: Date.now() });
  if (startedAtRef.current.phrase !== phrase) {
    startedAtRef.current = { phrase, startedAt: Date.now() };
  }
  const [elapsedState, setElapsedState] = useState<{ phrase: string; sec: number }>(() => ({ phrase, sec: 0 }));
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const reducedMotion = useReducedMotionFlag();
  // Lock initial enter fade decision at mount so offscreen/background/reduced-motion/unknown never enters with FadeIn,
  // and returning to focus never remounts or replays FadeIn.
  const mountFadeRef = useRef<boolean | null>(null);
  if (mountFadeRef.current === null) {
    mountFadeRef.current = appActive && isFocused && !reducedMotion;
  }

  useEffect(() => {
    const appSub = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active");
    });
    return () => {
      appSub.remove();
    };
  }, []);

  useEffect(() => {
    if (!appActive || !isFocused) return;
    const syncElapsed = () => {
      const sec = Math.max(0, Math.floor((Date.now() - startedAtRef.current.startedAt) / 1000));
      setElapsedState((prev) => (prev.phrase === phrase && prev.sec >= sec ? prev : { phrase, sec }));
    };
    syncElapsed();
    const timer = setInterval(syncElapsed, 1000);
    return () => clearInterval(timer);
  }, [appActive, isFocused, phrase]);

  const liveElapsedSec = Math.max(0, Math.floor((Date.now() - startedAtRef.current.startedAt) / 1000));
  const prevElapsedSec = elapsedState.phrase === phrase ? elapsedState.sec : 0;
  const elapsedSec = appActive && isFocused ? Math.max(prevElapsedSec, liveElapsedSec) : prevElapsedSec;

  const rowStyle = {
    alignSelf: "flex-start" as const,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 10,
    paddingHorizontal: 2,
    paddingVertical: 6,
    minHeight: 44,
  };
  const inner = (
    <>
      <View style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <MobileLivingCompanion mood="thinking" busy pauseWhenIdle={false} size={32} />
      </View>
      <Text
        testID="mobile-assistant-thinking-label"
        numberOfLines={1}
        style={{
          flexShrink: 1,
          minWidth: 0,
          color: p.muted,
          fontSize: 13.5,
          lineHeight: 20,
          fontFamily: fonts.bodySemi,
        }}
      >
        {phrase}
      </Text>
      {elapsedSec >= ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC ? (
        <Text
          testID="mobile-assistant-thinking-elapsed"
          style={{ flexShrink: 0, color: p.faint, fontSize: 11.5, lineHeight: 20, fontFamily: fonts.mono }}
        >
          {elapsedSec}s
        </Text>
      ) : null}
    </>
  );

  if (!mountFadeRef.current) {
    return (
      <View
        testID="mobile-assistant-thinking-orb"
        accessibilityLiveRegion="polite"
        accessibilityLabel={`${name}${phrase}`}
        style={rowStyle}
      >
        {inner}
      </View>
    );
  }

  return (
    <Animated.View
      testID="mobile-assistant-thinking-orb"
      entering={FadeIn.duration(ASSISTANT_THINKING_FADE_MS)}
      accessibilityLiveRegion="polite"
      accessibilityLabel={`${name}${phrase}`}
      style={rowStyle}
    >
      {inner}
    </Animated.View>
  );
});

/** Collapsible ChatUI-parity step chain rendered ABOVE an assistant reply (matching PC AssistantExecChain). */
const MOBILE_BROWSER_STEP_LABELS: Readonly<Record<string, string>> = {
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
  wait: "等待页面",
};

function formatMobileExecStepLabel(raw: string): string {
  const trimmed = raw.trim();
  const m = /^浏览器\s+([a-zA-Z_-]+)(?:\s+(.*))?$/.exec(trimmed);
  if (m) {
    const label = MOBILE_BROWSER_STEP_LABELS[m[1]!.toLowerCase()] ?? `浏览器 ${m[1]}`;
    const rest = m[2]?.trim();
    return rest ? `${label} · ${rest}` : label;
  }
  return trimmed;
}

const AssistantExecChain = memo(function AssistantExecChain({
  steps,
  traceSteps,
  thinking,
  isTurnActive = false,
  startedAt,
}: {
  steps: readonly string[];
  traceSteps?: readonly AssistantTraceStep[];
  thinking?: string;
  isTurnActive?: boolean;
  startedAt?: number;
}) {
  const p = usePalette();
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const timeline = useMemo(
    () =>
      buildMobileInterleavedTraceTimeline({
        steps,
        traceSteps,
        thinking,
        isTurnActive,
        formatStep: formatMobileExecStepLabel,
      }),
    [isTurnActive, steps, thinking, traceSteps],
  );
  const isLive = isTurnActive;
  const current = activeTraceEntry(timeline, isLive);
  const follow = useRef(true);
  const dragging = useRef(false);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const [expandedEntryIds, setExpandedEntryIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleEntryExpanded = useCallback((entryId: string) => {
    Haptics.selectionAsync().catch(() => undefined);
    setExpandedEntryIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }, []);
  const open = userToggled !== null ? userToggled : isLive;

  if (timeline.entries.length === 0) return null;
  const isSinglePureThinking =
    timeline.toolCount === 0 &&
    timeline.entries.length === 1 &&
    timeline.entries[0]?.kind === "thinking" &&
    !timeline.showTailPlanning;

  // Single pure-thinking turn: render ONE clean disclosure row (live OR settled) without
  // stacking a duplicate header + scroll item + footer row.
  if (isSinglePureThinking) {
    const single = timeline.entries[0]!;
    const singleExpanded = expandedEntryIds.has(single.id);
    const singleLabel = isLive ? "思考中…" : "思考过程";
    const singlePreview = single.preview.trim();
    return (
      <View style={{ alignSelf: "stretch", gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: singleExpanded }}
          accessibilityLabel={singlePreview ? `${singleLabel} · ${singlePreview}` : singleLabel}
          disabled={!single.expandable}
          onPress={() => {
            if (single.expandable) toggleEntryExpanded(single.id);
          }}
          hitSlop={6}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 2,
            paddingVertical: 3,
            opacity: single.expandable && pressed ? 0.65 : 1,
          })}
        >
          {isLive ? (
            <ActivityIndicator size={12} color={p.muted} />
          ) : (
            <MaterialCommunityIcons name="head-lightbulb-outline" size={14} color={p.faint} />
          )}
          <Text
            style={{
              flexShrink: 0,
              color: isLive ? p.ink : p.muted,
              fontSize: 12.5,
              fontFamily: fonts.bodySemi,
            }}
          >
            {singleLabel}
          </Text>
          {singlePreview ? (
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: p.faint,
                fontSize: 12,
                fontFamily: fonts.body,
              }}
            >
              {singlePreview}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          {isLive ? (
            <AssistantLiveElapsed active={isLive} startedAt={startedAt} color={p.faint} />
          ) : null}
          {single.expandable ? (
            <MaterialCommunityIcons
              name={singleExpanded ? "chevron-down" : "chevron-right"}
              size={14}
              color={p.faint}
            />
          ) : null}
        </Pressable>
        {singleExpanded && single.fullText ? (
          <View
            style={{
              marginLeft: 18,
              paddingLeft: 8,
              paddingVertical: 4,
              borderLeftWidth: 1.5,
              borderLeftColor: p.divider,
            }}
          >
            <Text style={{ color: p.muted, fontSize: 11.5, lineHeight: 17, fontFamily: fonts.body }}>
              {single.fullText}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  const headerSummary = assistantTraceHeading(timeline, isLive);
  const headerIcon = resolveMobileExecHeaderIcon({
    isLive, open, entries: timeline.entries, hasRunningThinking: current?.kind === "thinking",
    hasRunningTool: current?.kind === "tool", liveShowFooter: false, footerUsesSpinner: false,
  });
  const count = timeline.toolCount > 0 ? `${timeline.toolCount} 步` : "";
  const phase = current?.kind === "tool" ? "调用工具中，用时 " : "深度推演中，用时 ";

  return (
    <View style={{ alignSelf: "stretch", gap: 5 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="assistant-trace-header"
        accessibilityLabel={count ? `${headerSummary}，${count}` : headerSummary}
        onPress={() => {
          Haptics.selectionAsync().catch(() => undefined);
          follow.current = true;
          dragging.current = false;
          setUserToggled((prev) => !(prev !== null ? prev : isLive));
        }}
        hitSlop={6}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 2,
          paddingVertical: 3,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <MaterialCommunityIcons
          name={isLive && !current ? "brain" : headerIcon.iconName}
          size={16} color={headerIcon.isError ? p.error : p.muted}
        />
        <Text
          numberOfLines={isLive ? 2 : 1}
          style={{
            flex: 1, minWidth: 0, color: isLive ? p.ink : p.muted,
            fontSize: 13.5, lineHeight: 20, fontFamily: fonts.bodyBold, letterSpacing: 0.2,
          }}
        >
          {headerSummary}
        </Text>
        {isLive ? (
          <AssistantLiveElapsed active startedAt={startedAt} phaseLabel={phase} color={p.muted} />
        ) : count ? (
          <Text style={{ color: p.muted, fontSize: 12, fontFamily: fonts.body, flexShrink: 0 }}>
            {count}
          </Text>
        ) : null}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>
      {open ? (
        <ScrollView
          ref={scrollRef}
          nestedScrollEnabled
          testID="assistant-trace-list"
          style={{ maxHeight: 8 * 32 + 4, marginLeft: 9 }}
          contentContainerStyle={{
            paddingLeft: 13, paddingRight: 4, paddingVertical: 2,
            borderLeftWidth: 1, borderLeftColor: p.divider,
          }}
          scrollEventThrottle={32}
          onScrollBeginDrag={() => { dragging.current = true; follow.current = false; }}
          onScrollEndDrag={({ nativeEvent: e }) => {
            dragging.current = false;
            follow.current = shouldFollowTraceEnd(e.contentSize.height, e.layoutMeasurement.height, e.contentOffset.y, false);
          }}
          onMomentumScrollEnd={({ nativeEvent: e }) => {
            follow.current = shouldFollowTraceEnd(e.contentSize.height, e.layoutMeasurement.height, e.contentOffset.y, dragging.current);
          }}
          onContentSizeChange={() => {
            if (isLive && follow.current && !dragging.current && !expandedEntryIds.size) {
              scrollRef.current?.scrollToEnd({ animated: false });
            }
          }}
        >
          {timeline.entries.map((entry) => {
            const isExpanded = expandedEntryIds.has(entry.id);
            if (entry.kind === "thinking") {
              const isRunningThinking = current === entry;
              return (
                <View key={entry.id} style={{ gap: 3 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: isExpanded }}
                    disabled={!entry.expandable}
                    onPress={() => toggleEntryExpanded(entry.id)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      opacity: pressed ? 0.65 : 1,
                    })}
                  >
                    {isRunningThinking ? (
                      <ActivityIndicator size={11} color={p.accentText} />
                    ) : (
                      <MaterialCommunityIcons
                        name="head-lightbulb-outline"
                        size={13}
                        color={isExpanded ? p.ink : p.faint}
                      />
                    )}
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        color: isRunningThinking || isExpanded ? p.ink : p.muted,
                        fontSize: 12,
                        lineHeight: 17,
                        fontFamily: isRunningThinking ? fonts.bodySemi : fonts.body,
                      }}
                    >
                      {entry.preview?.trim() ? `${entry.title} · ${entry.preview.trim()}` : entry.title}
                    </Text>
                    {entry.expandable ? (
                      <MaterialCommunityIcons
                        name={isExpanded ? "chevron-down" : "chevron-right"}
                        size={12.5}
                        color={p.faint}
                      />
                    ) : null}
                  </Pressable>
                  {isExpanded && entry.fullText ? (
                    <View
                      style={{
                        marginLeft: 18,
                        paddingLeft: 8,
                        paddingVertical: 4,
                        borderLeftWidth: 1.5,
                        borderLeftColor: p.divider,
                      }}
                    >
                      <Text style={{ color: p.muted, fontSize: 11.5, lineHeight: 17, fontFamily: fonts.body }}>
                        {entry.fullText}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            }
            return (
              <AssistantTraceAction
                key={entry.id} entry={entry} expanded={isExpanded} palette={p}
                active={current === entry} onToggle={toggleEntryExpanded}
              />
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
});

/** Isolated 1s elapsed timer leaf for live assistant turns (0 parent re-renders, pauses when backgrounded). */
const AssistantLiveElapsed = memo(function AssistantLiveElapsed({
  active,
  startedAt,
  phaseLabel,
  prefix = "",
  suffix = "",
  color,
}: {
  active: boolean;
  startedAt?: number;
  phaseLabel?: string;
  prefix?: string;
  suffix?: string;
  color?: string;
}) {
  const p = usePalette();
  const resolveAnchor = (raw?: number): number => {
    const now = Date.now();
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= now ? raw : now;
  };
  const startedAtRef = useRef<number>(resolveAnchor(startedAt));
  const wasActiveRef = useRef<boolean>(active);
  if (active && !wasActiveRef.current) {
    startedAtRef.current = resolveAnchor(startedAt);
  }
  wasActiveRef.current = active;
  const [elapsedMs, setElapsedMs] = useState<number>(() => Math.max(0, Date.now() - startedAtRef.current));

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = () => setElapsedMs(Math.max(0, Date.now() - startedAtRef.current));
    const syncTimer = (state: string) => {
      if (state === "active") {
        tick();
        if (!timer) timer = setInterval(tick, 1000);
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    syncTimer(AppState.currentState ?? "active");
    const sub = AppState.addEventListener("change", (nextState) => syncTimer(nextState ?? "active"));
    return () => {
      sub.remove();
      if (timer) clearInterval(timer);
    };
  }, [active]);

  if (!active) return null;
  return (
    <Text
      accessibilityLabel={phaseLabel ? `${phaseLabel}${formatMobileLiveElapsed(elapsedMs)}` : undefined}
      numberOfLines={1}
      style={{
        flexShrink: 1,
        color: color ?? p.faint,
        fontSize: prefix ? 12 : 11,
        fontFamily: prefix ? fonts.bodySemi : fonts.mono,
      }}
    >
      {prefix}
      {formatMobileLiveElapsed(elapsedMs)}
      {suffix}
    </Text>
  );
});

const MOBILE_BUBBLE_SOLO_IMG_WIDTH = 216;
const MOBILE_BUBBLE_SOLO_IMG_HEIGHT = 152;
const MOBILE_BUBBLE_PAIR_IMG_WIDTH = 112;
const MOBILE_BUBBLE_PAIR_IMG_HEIGHT = 96;
const MOBILE_BUBBLE_GRID_IMG_SIZE = 78;

const MobileAssistantBubbleImages = memo(function MobileAssistantBubbleImages({ attachments }: { attachments: readonly AssistantItemAttachment[] }) {
  const p = usePalette();
  const server = useSettings((s) => s.server);
  const viewerId = useSettings((s) => s.deviceId);
  const [cacheEpoch, setCacheEpoch] = useState(() => getMobileAssistantAttachmentCacheEpoch());
  useEffect(() => subscribeMobileAssistantAttachmentCacheEpoch(setCacheEpoch), []);
  const imageAtts = useMemo(() => attachments.filter((att) => att.kind === "image"), [attachments]);
  const [resolvedMap, setResolvedMap] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const att of imageAtts) { const cached = getCachedMobileAssistantAttachmentUri(att, server, { viewerId }); if (cached) initial[att.id] = cached; }
    return initial;
  });
  const [failedIds, setFailedIds] = useState<Record<string, true>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const resolvedRef = useRef(resolvedMap); resolvedRef.current = resolvedMap;
  const failedRef = useRef(failedIds); failedRef.current = failedIds;
  const epochRef = useRef(cacheEpoch); epochRef.current = cacheEpoch;
  const inFlightIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setResolvedMap(() => {
      const initial: Record<string, string> = {};
      for (const att of imageAtts) { const cached = getCachedMobileAssistantAttachmentUri(att, server, { viewerId }); if (cached) initial[att.id] = cached; }
      return initial;
    });
    setFailedIds({}); setOpenIndex(null); inFlightIdsRef.current.clear();
  }, [cacheEpoch, server, viewerId]);

  useEffect(() => {
    let alive = true;
    const loadEpoch = cacheEpoch;
    const pending = imageAtts.filter((att) => !att.previewUrl && Boolean(att.url) && !resolvedRef.current[att.id] && !failedRef.current[att.id] && !inFlightIdsRef.current.has(att.id));
    if (pending.length === 0) return;
    for (const att of pending) inFlightIdsRef.current.add(att.id);
    void loadToken().then(async (token) => {
      for (const att of pending) {
        if (!alive || epochRef.current !== loadEpoch) break;
        const uri = await loadMobileAssistantAttachmentUri(att, server, token, { viewerId });
        inFlightIdsRef.current.delete(att.id);
        if (!alive || epochRef.current !== loadEpoch) break;
        if (uri) {
          setResolvedMap((prev) => (prev[att.id] === uri ? prev : { ...prev, [att.id]: uri }));
          setFailedIds((prev) => { if (!prev[att.id]) return prev; const next = { ...prev }; delete next[att.id]; return next; });
        } else {
          setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
        }
      }
    }).catch(() => {
      for (const att of pending) inFlightIdsRef.current.delete(att.id);
      if (!alive || epochRef.current !== loadEpoch) return;
      setFailedIds((prev) => { const next = { ...prev }; for (const att of pending) next[att.id] = true; return next; });
    });
    return () => { alive = false; for (const att of pending) inFlightIdsRef.current.delete(att.id); };
  }, [cacheEpoch, imageAtts, retryNonce, server, viewerId]);

  const retryAttachment = useCallback((att: AssistantItemAttachment) => {
    evictMobileAssistantAttachmentUri(att, server, { viewerId });
    inFlightIdsRef.current.delete(att.id);
    setResolvedMap((prev) => { if (!prev[att.id]) return prev; const next = { ...prev }; delete next[att.id]; return next; });
    setFailedIds((prev) => { if (!prev[att.id]) return prev; const next = { ...prev }; delete next[att.id]; return next; });
    setRetryNonce((n) => n + 1);
  }, [server, viewerId]);

  const lightboxItems = useMemo<MobileLightboxItem[]>(
    () => toMobileAssistantLightboxItems(imageAtts, resolvedMap),
    [imageAtts, resolvedMap],
  );

  if (imageAtts.length === 0) return null;
  const tileWidth =
    imageAtts.length === 1
      ? MOBILE_BUBBLE_SOLO_IMG_WIDTH
      : imageAtts.length === 2
        ? MOBILE_BUBBLE_PAIR_IMG_WIDTH
        : MOBILE_BUBBLE_GRID_IMG_SIZE;
  const tileHeight =
    imageAtts.length === 1
      ? MOBILE_BUBBLE_SOLO_IMG_HEIGHT
      : imageAtts.length === 2
        ? MOBILE_BUBBLE_PAIR_IMG_HEIGHT
        : MOBILE_BUBBLE_GRID_IMG_SIZE;

  const activeAtt = openIndex !== null ? imageAtts[openIndex] : undefined;
  const activeUri = activeAtt ? (resolvedMap[activeAtt.id] ?? activeAtt.previewUrl) : undefined;
  const activeFailed = activeAtt ? Boolean(failedIds[activeAtt.id]) : false;

  return (
    <>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: 6,
          maxWidth: imageAtts.length >= 3 ? MOBILE_BUBBLE_GRID_IMG_SIZE * 3 + 12 : undefined,
        }}
      >
        {imageAtts.map((att, idx) => {
          const uri = resolvedMap[att.id] ?? att.previewUrl;
          const isFailed = Boolean(failedIds[att.id]);
          return (
            <Pressable
              key={att.id}
              accessibilityRole="button"
              accessibilityLabel={isFailed ? `重新加载图片 ${att.name}` : `查看图片 ${att.name}`}
              onPress={() => {
                if (isFailed) {
                  retryAttachment(att);
                  return;
                }
                setOpenIndex(idx);
              }}
              style={({ pressed }) => ({
                width: tileWidth,
                height: tileHeight,
                borderRadius: radius.md,
                overflow: "hidden",
                backgroundColor: p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.84 : 1,
                paddingHorizontal: isFailed ? 6 : 0,
              })}
            >
              {uri && !isFailed ? (
                <Image
                  source={{ uri }}
                  resizeMode="cover"
                  style={{ width: "100%", height: "100%" }}
                  onError={() => {
                    if (epochRef.current !== cacheEpoch || (resolvedRef.current[att.id] ?? att.previewUrl) !== uri) return;
                    evictMobileAssistantAttachmentUri(att, server, { viewerId, expectedUri: uri, expectedEpoch: cacheEpoch });
                    setResolvedMap((prev) => { if (prev[att.id] !== uri) return prev; const next = { ...prev }; delete next[att.id]; return next; });
                    setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
                  }}
                />
              ) : isFailed ? (
                <View style={{ alignItems: "center", justifyContent: "center", gap: 4 }}>
                  <MaterialCommunityIcons name="image-broken-variant" size={20} color={p.muted} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 11, color: p.muted, fontFamily: fonts.bodySemi }}
                  >
                    点击重试
                  </Text>
                </View>
              ) : (
                <ActivityIndicator size="small" color={p.muted} />
              )}
            </Pressable>
          );
        })}
      </View>
      <MobileLightboxModal
        visible={openIndex !== null && lightboxItems.length > 0}
        items={lightboxItems}
        index={openIndex ?? 0}
        onIndexChange={setOpenIndex}
        loadingItem={Boolean(activeAtt && !activeUri && !activeFailed)}
        loadingLabel="正在加载图片…"
        errorText={activeFailed ? "图片加载失败，关闭后可点击缩略图重试" : null}
        onClose={() => setOpenIndex(null)}
      />
    </>
  );
});

const Bubble = memo(function Bubble({
  item,
  streaming = false,
  busyLabel = null,
  freshLive = false,
  streamKey,
  retrying = false,
  onRetryItem,
  onSwitchModelRetryItem,
  onOpenTask,
  onPrefillReply,
  onError,
}: {
  item: AssistantItem;
  streaming?: boolean;
  busyLabel?: string | null;
  freshLive?: boolean;
  streamKey?: string;
  retrying?: boolean;
  onRetryItem?: (itemId: string) => void;
  onSwitchModelRetryItem?: (itemId: string) => void;
  onOpenTask?: (taskId?: string) => void;
  onPrefillReply?: (prompt: string) => void;
  onError: (m: string) => void;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const server = useSettings((s) => s.server);
  const viewerId = useSettings((s) => s.deviceId);
  const getCachedMediaUri = useCallback((att: AssistantItemAttachment) => getCachedMobileAssistantAttachmentUri(att, server, { viewerId }), [server, viewerId]);
  const loadMediaUri = useCallback(async (att: AssistantItemAttachment) => loadMobileAssistantAttachmentUri(att, server, await loadToken(), { viewerId }), [server, viewerId]);
  const retryMediaUri = useCallback((att: AssistantItemAttachment) => { evictMobileAssistantAttachmentUri(att, server, { viewerId }); }, [server, viewerId]);
  const handleMediaLoadError = useCallback((att: AssistantItemAttachment, expectedUri: string, expectedEpoch: number) => { evictMobileAssistantAttachmentUri(att, server, { viewerId, expectedUri, expectedEpoch }); }, [server, viewerId]);
  const openSignedMedia = useCallback(async (att: AssistantItemAttachment) => {
    let targetUrl: string | null = null;
    if (att.url) targetUrl = await requestMobileMediaSignedUrl(att, server, await loadToken(), { viewerId });
    else if (att.previewUrl && /^https?:\/\//i.test(att.previewUrl)) targetUrl = att.previewUrl;
    if (!targetUrl) { onError("无法获取媒体播放链接，请稍后重试"); return; }
    try { await Linking.openURL(targetUrl); } catch { onError("无法打开媒体，请稍后重试"); }
  }, [onError, server, viewerId]);
  const styles = useMemo(() => {
    let byScale = assistantMdStyleCache.get(p);
    if (!byScale) {
      byScale = new Map();
      assistantMdStyleCache.set(p, byScale);
    }
    const cached = byScale.get(scale);
    if (cached) return cached;
    const base = mdStyles(p, scale);
    const next = {
      ...base,
      link: {
        color: p.accentText,
        textDecorationLine: "none" as const,
        fontFamily: fonts.bodySemi,
      },
    };
    byScale.set(scale, next);
    return next;
  }, [p, scale]);
  const canSmoothStream = item.role === "assistant" && !item.error && !item.action && item.via !== "voice";
  const rawMarkdown = item.text || "";
  const { displayedText: animatedText, isAnimating } = useSmoothStreamText(rawMarkdown, streaming && canSmoothStream, {
    animateFromStart: freshLive && canSmoothStream,
    allowDrainAfterStop: canSmoothStream,
    instant: !canSmoothStream,
    streamKey,
  });
  const displayedText = firstReplyFrame(animatedText, rawMarkdown);
  const activeStream = canSmoothStream && (streaming || isAnimating);
  const stableOffsetRef = useRef(0);
  const prevStreamKeyRef = useRef(streamKey);
  const mdSplit = useMemo(() => {
    if (!activeStream) {
      stableOffsetRef.current = 0;
      return null;
    }
    if (prevStreamKeyRef.current !== streamKey || displayedText.length < stableOffsetRef.current) {
      prevStreamKeyRef.current = streamKey;
      stableOffsetRef.current = 0;
    }
    const res = splitStableMarkdownPrefix(displayedText, stableOffsetRef.current);
    if (res.splitIndex > stableOffsetRef.current) stableOffsetRef.current = res.splitIndex;
    return res;
  }, [activeStream, displayedText, streamKey]);
  const [copied, setCopied] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const [actionBarOpen, setActionBarOpen] = useState(false);
  const [mediaLightbox, setMediaLightbox] = useState<MobileLightboxItem | null>(null);
  const reducedMotion = useReducedMotionFlag();
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!item.text) return;
    void Clipboard.setStringAsync(item.text);
    Haptics.selectionAsync().catch(() => undefined);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  }, [item.text]);

  if (item.action) {
    return (
      <MobileAssistantActionCard
        item={item}
        palette={p}
        onDecide={decideAction}
        onEditInChat={onPrefillReply}
        onError={onError}
        renderAgentLink={(agentKey, compact) => {
          const ag = findAgent(agentKey);
          return ag ? <AgentLink agentKey={ag.key} compact={compact} /> : null;
        }}
      />
    );
  }

  if (item.role === "notice" && item.notice) {
    return <NoticeBubble item={item} onOpenTask={onOpenTask} onPrefillReply={onPrefillReply} />;
  }

  if (item.role === "user") {
    const cleanUserText = stripRedundantChannelPrefix(item.text || "", item.origin);
    const hasImages = Boolean(item.attachments?.some((att) => att.kind === "image"));
    const hasNonImages = Boolean(item.attachments?.some((att) => att.kind !== "image"));
    const hasText = Boolean(cleanUserText.trim());
    return (
      <View style={{ alignSelf: "flex-end", maxWidth: "78%", gap: 4, alignItems: "flex-end" }}>
        {hasText || (!hasImages && !hasNonImages) ? (
          <View style={{ backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: 18, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 9 }}>
            <Text selectable style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 23.5 * scale }}>{cleanUserText}</Text>
          </View>
        ) : null}
        {hasImages && item.attachments ? <MobileAssistantBubbleImages attachments={item.attachments} /> : null}
        {hasNonImages && item.attachments ? (
          <MobileAssistantMediaAttachments attachments={item.attachments} palette={p} server={server} viewerId={viewerId} getCachedUri={getCachedMediaUri} loadMediaUri={loadMediaUri} onRetryMedia={retryMediaUri} onMediaLoadError={handleMediaLoadError} onOpenMedia={openSignedMedia} onPreviewImage={(att, uri) => setMediaLightbox({ id: att.id, name: att.caption || att.name, uri, mime: att.mime, sizeBytes: att.size })} />
        ) : null}
        {item.error ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2 }}>
            <Text style={{ color: p.error, fontSize: 12 * scale, fontFamily: fonts.bodySemi }}>发送失败，消息未送达</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="重试发送" onPress={() => void assistantMod.retryFailedAssistantSend?.(item.id).catch((err) => onError((err as Error)?.message || "重试发送失败"))}>
              <Text style={{ color: p.accentText, fontSize: 12 * scale, fontFamily: fonts.bodySemi }}>重试</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="移除失败消息" onPress={() => assistantMod.dismissFailedAssistantSend?.(item.id)}>
              <Text style={{ color: p.muted, fontSize: 12 * scale, fontFamily: fonts.body }}>移除</Text>
            </Pressable>
          </View>
        ) : null}
        <Meta item={item} />
        {mediaLightbox ? <MobileLightboxModal visible items={[mediaLightbox]} index={0} onClose={() => setMediaLightbox(null)} /> : null}
      </View>
    );
  }

  const isTurnActive = Boolean(streaming || resolveMobileAssistantTurnActive(item));
  const replyOutcome = useMemo(
    () => {
      const metaItem = item as AssistantItem & { stopped?: boolean; stopReason?: string; runStatus?: string; failureCode?: string; failureReason?: string };
      return classifyMobileReplyOutcome({
        role: item.role,
        text: item.text,
        error: item.error,
        stopped: metaItem.stopped,
        stopReason: metaItem.stopReason,
        runStatus: metaItem.runStatus,
        failureCode: metaItem.failureCode,
        failureReason: metaItem.failureReason,
        streaming: isTurnActive,
        hasAction: Boolean(item.action),
        hasNotice: Boolean(item.notice),
      });
    },
    [isTurnActive, item],
  );
  const hasSteps = Boolean(item.thinking?.trim() || (item.traceSteps?.length ?? 0) > 0 || (item.steps?.length ?? 0) > 0);
  const pluginSetupCard = readMobilePluginSetupCard(item);
  const hasVisibleBody = Boolean(item.text?.trim()) || Boolean(item.error) || (!hasSteps && !item.connectorSetupCard && !pluginSetupCard);
  const liveFooterLabel = normalizeMobileLivePhaseLabel(busyLabel, DEFAULT_MOBILE_LIVE_FOOTER_LABEL);
  const awaitingFirstToken = Boolean(isTurnActive && !rawMarkdown.trim() && !hasSteps && !item.error);
  const plainFeatheredStream = Boolean(activeStream && !mdSplit?.stable && displayedText && !/[#*`\[\]<>|_~]/.test(displayedText));

  if (replyOutcome.kind !== "ok") {
    return (
      <View style={{ alignSelf: "stretch", alignItems: "flex-start", gap: 5 }}>
        {hasSteps ? (
          <AssistantExecChain steps={item.steps ?? []} traceSteps={item.traceSteps} thinking={item.thinking} isTurnActive={false} startedAt={item.ts} />
        ) : null}
        <MobileFailedReplyCard
          outcome={replyOutcome}
          palette={p}
          scale={scale}
          timeLabel={item.ts ? clock(item.ts) : null}
          retrying={retrying}
          canRetry={Boolean(onRetryItem)}
          canSwitchModel={Boolean(onSwitchModelRetryItem)}
          copied={copied}
          onRetry={onRetryItem ? () => onRetryItem(item.id) : undefined}
          onSwitchModelRetry={onSwitchModelRetryItem ? () => onSwitchModelRetryItem(item.id) : undefined}
          onCopy={handleCopy}
          testIDPrefix={`mobile-assistant-failed-${item.id}`}
        />
      </View>
    );
  }

  return (
    <View style={{ alignSelf: "stretch", alignItems: "flex-start", gap: 5 }}>
      {hasSteps ? (
        <AssistantExecChain steps={item.steps ?? []} traceSteps={item.traceSteps} thinking={item.thinking} isTurnActive={isTurnActive && !item.text?.trim()} startedAt={item.ts} />
      ) : null}
      {item.error ? (
        <View style={{ alignSelf: "stretch", backgroundColor: p.errorContainer, borderWidth: 1, borderColor: p.errorBorder, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm }}>
          <Text style={{ color: p.error, fontSize: 14.5 * scale, lineHeight: 21 * scale }}>{item.text || "出错了"}</Text>
        </View>
      ) : hasVisibleBody ? (
        <Pressable
          disabled={isTurnActive || !item.text?.trim()}
          onLongPress={() => { if (item.text?.trim()) setActionBarOpen((v) => !v); }}
          style={{ alignSelf: "stretch", paddingHorizontal: 2, paddingVertical: space.xxs }}
        >
          {item.via === "voice" ? (
            <Text style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{item.text}</Text>
          ) : awaitingFirstToken ? (
            <CalmWaitingBubble accessibilityLabel={liveFooterLabel} appearance="status" palette={p} reducedMotion={reducedMotion} active={isTurnActive} />
          ) : plainFeatheredStream ? (
            <FeatheredStreamText text={displayedText} streaming={activeStream} reducedMotion={reducedMotion} palette={p} style={{ fontSize: 16 * scale, lineHeight: 24 * scale }} />
          ) : mdSplit && mdSplit.stable ? (
            <>
              <StableAssistantMdBlock text={mdSplit.stable} styles={styles} />
              {mdSplit.tail ? <Md style={styles}>{mdSplit.tail}</Md> : null}
            </>
          ) : displayedText ? (
            <Md style={styles}>{displayedText}</Md>
          ) : null}
        </Pressable>
      ) : null}
      <SpringMessageActionBar
        visible={actionBarOpen && !isTurnActive && Boolean(item.text?.trim())}
        copied={copied}
        palette={p}
        reducedMotion={reducedMotion}
        onCopy={handleCopy}
        onRetry={onPrefillReply && item.text?.trim() ? () => onPrefillReply(`请重新整理并回复：${item.text.slice(0, 80)}`) : undefined}
        onQuote={onPrefillReply && item.text?.trim() ? () => onPrefillReply(`> ${item.text.slice(0, 120)}\n`) : undefined}
        onDismiss={() => setActionBarOpen(false)}
      />
      {item.attachments?.length ? (
        <MobileAssistantMediaAttachments attachments={item.attachments} palette={p} server={server} viewerId={viewerId} includeImages getCachedUri={getCachedMediaUri} loadMediaUri={loadMediaUri} onRetryMedia={retryMediaUri} onMediaLoadError={handleMediaLoadError} onOpenMedia={openSignedMedia} onPreviewImage={(att, uri) => setMediaLightbox({ id: att.id, name: att.caption || att.name, uri, mime: att.mime, sizeBytes: att.size })} />
      ) : null}
      {mediaLightbox ? <MobileLightboxModal visible items={[mediaLightbox]} index={0} onClose={() => setMediaLightbox(null)} /> : null}
      {item.connectorSetupCard ? <MobileConnectorSetupCard card={item.connectorSetupCard} palette={p} onOpenSettings={() => router.push("/assistant-config/plugins?tab=sources" as Href)} /> : null}
      {pluginSetupCard ? <MobilePluginSetupCard card={pluginSetupCard} palette={p} onOpenDetails={(pluginId) => router.push(`/assistant-config/plugins?tab=plugins&plugin=${encodeURIComponent(pluginId)}` as Href)} /> : null}
      {item.incidentKey ? <MobileInlineProjectProxyReceipt incidentKey={item.incidentKey} palette={p} onEnterProject={() => router.navigate("/agents")} /> : null}
      {(item.anchors?.length || item.collapsibleDetails?.length || item.actions?.length) ? (
        <MobileInlineExtras anchors={item.anchors} collapsibleDetails={item.collapsibleDetails} actions={item.actions} summaryText={item.text} incidentKey={item.incidentKey} acknowledged={item.acknowledged} onOpenAgent={openAgent} onOpenTask={onOpenTask} onPrefillReply={onPrefillReply} />
      ) : null}
      {isTurnActive ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10, paddingLeft: 2, paddingTop: 1 }}>
          <Meta item={item} />
          {item.text?.trim() ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="选择文本"
                hitSlop={6}
                onPress={() => setSelectOpen(true)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
              >
                <MaterialCommunityIcons name="cursor-text" size={11.5} color={p.faint} />
                <Text style={{ color: p.faint, fontSize: 11 }}>选择</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制回复内容"
                hitSlop={6}
                onPress={handleCopy}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
              >
                <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={11.5} color={copied ? p.accentText : p.faint} />
                <Text style={{ color: copied ? p.accentText : p.faint, fontSize: 11 }}>{copied ? "已复制" : "复制"}</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      )}
      {selectOpen && item.text ? (
        <MobileTextSelectModal visible text={item.text} onClose={() => setSelectOpen(false)} />
      ) : null}
    </View>
  );
});

function Meta({ item }: { item: AssistantItem }) {
  const p = usePalette();
  const isUser = item.role === "user";
  const microLabel = formatMobileOriginMicroIndicator(item.origin, isUser ? "user" : "assistant");
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        justifyContent: isUser ? "flex-end" : "flex-start",
        gap: 5,
        paddingHorizontal: 2,
      }}
    >
      {isUser && microLabel ? (
        <>
          <MobileChannelOriginMicro origin={item.origin} role="user" palette={p} />
          <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
        </>
      ) : null}
      {item.via === "voice" ? <CuteIcon name="mic" size={12} color={p.faint} strokeWidth={2.4} /> : null}
      <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(item.ts)}</Text>
      {!isUser && microLabel ? (
        <>
          <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
          <MobileChannelOriginMicro origin={item.origin} role="assistant" palette={p} />
        </>
      ) : null}
    </View>
  );
}

const COMPOSER_THUMB_SIZE_PX = 60;
const COMPOSER_THUMB_REMOVE_SIZE_PX = 22;

/** Controlled composer isolated from AssistantScreen via AssistantComposerSlot. */
function Composer({
  name,
  value,
  pictures,
  picking,
  canAttach,
  onChangeText,
  onAttach,
  onRemovePicture,
  onPreviewPicture,
  onSend,
  onStop,
  onCall,
  busy,
  sending,
  voice,
  inCall,
}: {
  name: string;
  value: string;
  pictures: readonly Attachment[];
  picking: boolean;
  canAttach: boolean;
  onChangeText: (text: string) => void;
  onAttach: () => void;
  onRemovePicture: (id: string) => void;
  onPreviewPicture: (index: number) => void;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  onCall: () => void;
  busy: boolean;
  sending: boolean;
  voice: boolean;
  inCall: boolean;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const textScale = useSettings((x) => x.textScale);
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const focused = useIsFocused();
  const { keyboardHeight } = useKeyboardState();
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const empty = !value.trim() && pictures.length === 0;
  const metrics = computeComposerBarMetrics(width, textScale);
  const composerBoundary = useMobileBottomBoundary({ tabBarMode: mobileUiV3 ? "floating" : "docked", keyboardConsumedByAncestor: true, active: focused });
  const companionProgress = computeKeyboardCompanionProgress({ imeHeight: keyboardHeight, navInset: insets.bottom });
  const padLeft = horizontalPad(metrics.outerMargin, insets.left);
  const padRight = horizontalPad(metrics.outerMargin, insets.right);
  const handlePressSend = () => {
    inputRef.current?.blur?.();
    void onSend(value);
  };
  return (
    <ComposerSwipeDismissSurface style={{ flexShrink: 0 }}>
      {pictures.length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: space.xs }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.md, paddingLeft: padLeft, paddingRight: space.sm, paddingTop: 12, paddingBottom: 2 }} keyboardShouldPersistTaps="always">
            {pictures.map((x, i) => (
              <View key={x.id} style={{ width: COMPOSER_THUMB_SIZE_PX, height: COMPOSER_THUMB_SIZE_PX }}>
                <Pressable accessibilityRole="button" accessibilityLabel={`预览要发送的第 ${i + 1} 张图片`} onPress={() => onPreviewPicture(i)} style={({ pressed }) => ({ opacity: pressed ? 0.82 : 1 })}>
                  <Image source={{ uri: `data:${x.mime};base64,${x.data}` }} accessibilityLabel={`要发送的第 ${i + 1} 张图片`} style={{ width: COMPOSER_THUMB_SIZE_PX, height: COMPOSER_THUMB_SIZE_PX, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }} />
                </Pressable>
                <Pressable onPress={() => onRemovePicture(x.id)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`移除第 ${i + 1} 张图片`} style={({ pressed }) => ({ position: "absolute", top: -7, right: -7, width: COMPOSER_THUMB_REMOVE_SIZE_PX, height: COMPOSER_THUMB_REMOVE_SIZE_PX, borderRadius: COMPOSER_THUMB_REMOVE_SIZE_PX / 2, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.primaryPressed : p.primary, borderWidth: 2, borderColor: p.surface })}>
                  <MaterialCommunityIcons name="close" size={12} color={p.onPrimary} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
          <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 12, paddingRight: padRight }}>{`${pictures.length}/${MOBILE_ASSISTANT_MAX_IMAGES}`}</Text>
        </View>
      ) : null}
      <View
        style={{
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: space.sm,
          marginLeft: padLeft,
          marginRight: padRight,
          marginBottom: composerBoundary.composerBottomMargin,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          borderRadius: radius.xl,
          paddingLeft: 5,
          paddingRight: 5,
          paddingVertical: 5,
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0.2 : 0.06,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: p.dark ? 0 : 2,
        }}
      >
        <View style={{ opacity: 0.55 + 0.45 * companionProgress, transform: [{ scale: 0.88 + 0.12 * companionProgress }] }}>
          <IconTile icon="image" size={metrics.actionHeight} disabled={!canAttach || picking || sending} onPress={onAttach} a11y="添加图片，和消息一起发给助理" />
        </View>
        <TextInput
          ref={inputRef}
          value={value}
          onChangeText={onChangeText}
          onFocus={bumpKeyboardShowSeq}
          blurOnSubmit={false}
          placeholder={`和${name}说点什么…`}
          placeholderTextColor={p.faint}
          multiline
          style={{
            flex: 1,
            minWidth: 0,
            fontFamily: fonts.body,
            fontSize: 16 * textScale,
            lineHeight: 24 * textScale,
            color: p.ink,
            maxHeight: Math.min(composerBoundary.maxComposerInputHeight, Math.round(24 * textScale * 6) + 16),
            paddingVertical: 9,
          }}
          accessibilityLabel={`发给${name}的消息`}
        />
        {/* Stable right-hand action slot wrapper so toggling empty/busy never alters TextInput's sibling tree or drops focus. */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          {busy ? (
            <>
              {!empty ? (
                <SendPill
                  width={metrics.sendWidth}
                  height={metrics.actionHeight}
                  disabled={sending}
                  a11y="发送并切换指令"
                  onPress={handlePressSend}
                />
              ) : null}
              <IconTile
                icon="stop"
                tone="danger"
                size={metrics.actionHeight}
                onPress={onStop}
                a11y="停止当前回复"
              />
            </>
          ) : empty && voice && !inCall ? (
            <IconTile icon="mic" tone="primary" size={metrics.actionHeight} onPress={onCall} a11y={`和${name}语音通话`} />
          ) : (
            <SendPill
              width={metrics.sendWidth}
              height={metrics.actionHeight}
              disabled={empty || sending}
              onPress={handlePressSend}
            />
          )}
        </View>
      </View>
    </ComposerSwipeDismissSurface>
  );
}
