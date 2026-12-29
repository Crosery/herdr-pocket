import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import { ActivityIndicator, AppState, FlatList, Image, Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, TextInput, useWindowDimensions, View, type FlatListProps, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import * as Linking from "expo-linking";
import Animated, { FadeIn } from "react-native-reanimated";
import { groupQuietBackgroundNotices, parseTeaInviteLink, stripRedundantChannelPrefix, type Agent, type AssistantAction, type AssistantItem, type AssistantItemAttachment, type AssistantTraceStep, type Device, type QuietNoticeGroupEntry } from "@herdr-pocket/protocol";
import { Card, HarnessAvatar, IconTile, PageBackground, PocketToast, SendPill } from "../../components/ui";
import { MobileLightboxModal, type MobileLightboxItem } from "../../components/MobileLightboxModal";
import { CuteIcon } from "../../components/icons";
import { CompanionPickerSheet, MobileLivingCompanion } from "../../components/MobileLivingCompanion";
import { MobileCalendarTab } from "../../components/MobileCalendarTab";
import { MobileTeaHouseView } from "../../components/MobileTeaHouseView";
import { openAgent } from "../../components/agents";
import { mdStyles } from "../../components/chat";
import { Md } from "../../components/md";
import { MobileTextSelectModal } from "../../components/MobileTextSelectModal";
import { CallBar, CallScreen } from "../../components/CallScreen";
import { AgentLink, MobileInlineExtras, NoticeBubble, NoticeIcon, noticeLook } from "../../components/notice";
import { MobileConnectorSetupCard } from "../../components/MobileConnectorSetupCard";
import { MobilePluginSetupCard, readMobilePluginSetupCard } from "../../components/MobilePluginSetupCard";
import { MobileInlineProjectProxyReceipt, MobileProjectOverviewStrip } from "../../components/MobileProjectBotProxyCard";
import { MobileQuietBackgroundNoticeGroup } from "../../components/MobileQuietBackgroundNoticeGroup";
import { createHeroScroll } from "../../lib/phoneHeroScroll";
import { hasMeaningfulLayoutHeightChange } from "../../lib/mobileScrollStability";
import { releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { resolveMobileExecHeaderIcon, resolveMobileExecHeaderSummary } from "../../lib/mobileTapPerf";
import { ExperimentalAssistantHub } from "../../components/experimental/ExperimentalAssistantHub";
import { MobileChannelOriginMicro } from "../../components/MobileChannelOriginMicro";
import { MobileAssistantMediaAttachments } from "../../components/MobileAssistantMediaAttachments";
import { formatMobileOriginMicroIndicator } from "../../lib/assistantInlineProse";
import { RemindersSheet } from "../../components/reminders";
import { PocketKeyboardAvoidingView } from "../../components/PocketKeyboardAvoidingView";
import { PocketButton } from "../../components/pocket";
import { useMobileBottomBoundary } from "../../lib/useMobileBottomBoundary";
import { router, useFocusEffect, useIsFocused, useLocalSearchParams, type Href } from "expo-router";
import { clearAssistant, decideAction, getAssistantItemRenderKey, hydrateWarmAssistantSnapshot, loadAssistant, sendToAssistant, setAssistantWatching, stopAssistantTurn, useAssistant, useAssistantDraft } from "../../lib/assistant";
import { loadMobileProjectBotOverview } from "../../lib/mobileProjectBotClient";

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
  DEFAULT_MOBILE_LIVE_PLANNING_LABEL,
  MOBILE_COMPANION_MOOD_META,
  buildMobileInterleavedTraceTimeline,
  classifyMobileToolIconName,
  deriveMobileCompanionMood,
  extractCompanionConversationContext,
  formatMobileExecFooterPhase,
  formatMobileExecStepsSummary,
  formatMobileLiveElapsed,
  formatMobileToolCompactPreview,
  normalizeMobileLivePhaseLabel,
  normalizeMobileThinkingLabel,
  resolveAssistantDisplayName,
  resolveMobileAssistantTurnActive,
  resolveMobileExecLivePresentation,
  type MobileCompanionMood,
} from "../../lib/mobileCompanion";
import { dismissCallMessage, startCall, useVoice } from "../../lib/voice";
import { allAgents, findAgent, useLive, useSettings } from "../../lib/store";
import { agentSpace, agentTitle, relTime } from "../../lib/format";
import { computeComposerBarMetrics, computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { isMockServer } from "../../lib/mock";
import { pingNow } from "../../lib/relay";
import { loadToken } from "../../lib/auth";
import { canPickImages, pickImages, type Attachment } from "../../lib/attach";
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

export default function AssistantScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const items = useAssistant((s) => s.items);
  const busy = useAssistant((s) => s.busy);
  const busyLabel = useAssistant((s) => s.busyLabel);
  const ready = useAssistant((s) => s.ready);
  const voice = useAssistant((s) => s.voice);
  const loaded = useAssistant((s) => s.loaded);
  const error = useAssistant((s) => s.error);
  const reminders = useAssistant((s) => s.reminders);
  const teaHouseEnabled = useAssistant((s) => s.teaHouseEnabled);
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
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const focused = useIsFocused();
  const list = useRef<FlatList<QuietNoticeGroupEntry<AssistantItem>>>(null);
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

  useFocusEffect(
    useCallback(() => {
      releaseAgentOpenGuard();
      setAssistantWatching(true);
      setNow(Date.now());
      return () => {
        setAssistantWatching(false);
        Keyboard.dismiss();
      };
    }, []),
  );

  const pendingActionsCount = useMemo(() => countPendingAssistantActions(items), [items]);
  const needsYouCount = blockedAgentsCount + pendingActionsCount;
  const assistantName = useMemo(() => resolveAssistantDisplayName(assistantCustomName), [assistantCustomName]);
  const convoSlice = useMemo(() => extractCompanionConversationContext(items), [items]);

  /** Sends `raw` (and optional images); clears matching composer state via optimistic generation-fenced assistant store. */
  const send = useCallback(async (raw: string, pictures: readonly Attachment[] = []): Promise<boolean> => {
    const t = raw.trim();
    const stagedPics = pictures.length > 0 ? [...pictures] : [];
    const hasImages = stagedPics.length > 0;
    if ((!t && !hasImages) || sendingRef.current) return false;
    const submission = hasImages ? buildMobileAssistantImageSubmission(stagedPics) : null;
    if (!t && (!submission || submission.images.length === 0)) {
      setToast("所选图片格式暂不支持，请换一张 PNG/JPEG/WebP/GIF 图片");
      return false;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      // Clear draft & staged pictures immediately when they still match submitted content; on error restore ONLY if untouched.
      useAssistantDraft.getState().applySendResult(raw, true);
      if (hasImages) {
        useAssistantDraft.getState().clearPictures();
      }
      const sendPromise = sendToAssistant(
        t,
        submission && submission.images.length > 0
          ? { images: submission.images, previewAttachments: submission.previewAttachments }
          : undefined,
      );
      setSendScrollSeq((prev) => prev + 1);
      await sendPromise;
      return true;
    } catch (e) {
      // Restore draft / pictures ONLY if user has not already edited them while failed send was in flight.
      const draftState = useAssistantDraft.getState();
      if (raw && draftState.draft === "") {
        draftState.setDraft(raw);
      }
      if (hasImages && draftState.pictures.length === 0) {
        draftState.setPictures(stagedPics);
      }
      setToast((e as Error).message);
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
  const handleOpenV3Task = useCallback(() => setShowReminders(true), []);
  const handlePrefillReply = useCallback((prompt: string) => useAssistantDraft.getState().setDraft(prompt), []);

  async function call_() {
    setCallOpen(true);
    const err = await startCall();
    if (err) setToast(err);
  }

  const online = link === "online" || isMockServer(server);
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
  const asstRoomMdStyles = useMemo(() => mdStyles(p, useSettings.getState().textScale), [p]);
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const scrollBottomPad = mobileUiV3 ? asstBoundary.listBottomPadding : space.xxl;
  const currentMood = useMemo(
    () =>
      deriveMobileCompanionMood({
        busy: busy || inCall,
        busyLabel,
        blockedCount: needsYouCount,
        hasError: Boolean(error) || convoSlice.hasError,
        lastConversationRole: convoSlice.lastConversationRole,
        lastConversationText: convoSlice.lastConversationText,
        lastNoticeText: convoSlice.lastNoticeText,
      }),
    [busy, busyLabel, convoSlice.hasError, convoSlice.lastConversationRole, convoSlice.lastConversationText, convoSlice.lastNoticeText, error, inCall, needsYouCount],
  );

  if (mobileUiV3) {
    return (
      <PageBackground>
        <ExperimentalAssistantHub
          palette={p} assistantName={assistantName}
          online={online} coveredByCall={inCall && callOpen}
          busy={busy} busyLabel={busyLabel}
          onOpenPicker={handleOpenPicker}
          onError={setToast}
          onSendFollowUp={send} heroScroll={heroScroll}
          renderCompanion={size => <MobileLivingCompanion mood={currentMood} busy={busy || inCall} size={size} />}
          renderKeyboardAvoiding={(children) => <PocketKeyboardAvoidingView enabled={focused} style={{ flex: 1 }}>{children}</PocketKeyboardAvoidingView>}
          renderMarkdown={(mdText) => <Md style={asstRoomMdStyles}>{mdText}</Md>}
          renderChatBody={() => (
            <AssistantChatBody listRef={list} atBottomRef={atBottomRef} heroScroll={heroScroll} scopeKey={server ?? "default"} chatVisible={focused} sendScrollSeq={sendScrollSeq} items={items} loaded={loaded} busy={busy} busyLabel={busyLabel} voice={voice || isMockServer(server)} companionName={assistantName} mood={currentMood} padLeft={padLeft} padRight={padRight} onPickSuggestion={handlePickSuggestion} onOpenPicker={handleOpenPicker} onOpenTask={handleOpenV3Task} onPrefillReply={handlePrefillReply} onError={setToast} />
          )}
          renderComposer={() => (
            <>
              {inCall && !callOpen ? <CallBar name={assistantName} onExpand={() => setCallOpen(true)} /> : null}
              <AssistantComposerSlot companionName={assistantName} onSend={send} onStop={handleStopTurn} onCall={() => void call_()} onError={setToast} busy={busy} sending={sending} voice={voice || isMockServer(server)} inCall={inCall} />
            </>
          )}
        />
        {inCall && callOpen ? <CallScreen boundary={asstBoundary} name={assistantName} onMinimize={foldCall} /> : null}
        {pickerOpen ? <CompanionPickerSheet visible mood={currentMood} onDismiss={() => setPickerOpen(false)} /> : null}
        <PocketToast visible={!!toast || !!callMessage} message={toast ?? callMessage} tone={!toast && (callMessage === "挂断了" || callMessage === "通话结束了") ? "hangup" : "error"} bottom={asstBoundary.toastBottomOffset} onDismiss={() => (toast ? setToast(null) : dismissCallMessage())} />
      </PageBackground>
    );
  }

  return (
    <PageBackground>
      {/* Editorial monochrome header: balanced left spacer + centered living companion trigger + right shortcuts + 3-segment switcher (对话 | 今日 | 日历) */}
      <View
        style={{
          flexShrink: 0,
          paddingTop: insets.top + space.sm,
          paddingLeft: padLeft,
          paddingRight: padRight,
          backgroundColor: p.pageTop,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: p.divider,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 56 }}>
          {/* Left balanced spacer matching right action cluster width so the living companion stays optically centered */}
          <View style={{ width: 114 }} pointerEvents="none" />

          {/* Pure centered living companion avatar (zero right-side title/mood/status text chrome) */}
          <AssistantHeaderCompanion
            baseMood={currentMood}
            busy={busy || inCall}
            busyLabel={busyLabel}
            blockedCount={needsYouCount}
            hasError={Boolean(error) || convoSlice.hasError}
            lastConversationRole={convoSlice.lastConversationRole}
            lastConversationText={convoSlice.lastConversationText}
            lastNoticeText={convoSlice.lastNoticeText}
            statusHint={statusHint}
            onPress={() => setPickerOpen(true)}
          />

          {/* Right balanced actions: Assistant Plugins shortcut + Memory Mesh shortcut + Reminders bell */}
          <View style={{ width: 114, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
            <Pressable
              testID="mobile-assistant-plugins-btn"
              accessibilityRole="button"
              accessibilityLabel="助理插件"
              hitSlop={6}
              onPress={() => {
                Keyboard.dismiss();
                router.push("/assistant-config/plugins?tab=plugins" as Href);
              }}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="puzzle-outline" size={17} color={p.ink} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="记忆网"
              hitSlop={6}
              onPress={() => {
                Keyboard.dismiss();
                router.push("/assistant-config/memories" as Href);
              }}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="graph-outline" size={17} color={p.ink} />
            </Pressable>
            <View>
              <IconTile
                icon="bell"
                tone="plain"
                size={34}
                iconSize={17}
                onPress={() => setShowReminders(true)}
                a11y={`提醒，${reminders.length} 个`}
              />
              {reminders.length ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    right: 2,
                    top: 2,
                    minWidth: 16,
                    height: 16,
                    borderRadius: 8,
                    backgroundColor: p.primary,
                    alignItems: "center",
                    justifyContent: "center",
                    paddingHorizontal: 3,
                  }}
                >
                  <Text style={{ color: p.onPrimary, fontSize: 10, fontFamily: fonts.monoBold }}>{reminders.length}</Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        {/* Sleek segment switcher: 对话 | 今日 | 日历 (plus 伙伴 when experimental flag is ON) */}
        <View
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: teaHouseEnabled ? 18 : 24,
            marginTop: space.xs,
          }}
        >
          {visibleSegments.map((tab) => {
            const selected = segment === tab.key;
            const showNeedsDot = tab.key === "today" && needsYouCount > 0;
            const showTeaBadge = tab.key === "teahouse" && teaUnread > 0;
            return (
              <Pressable
                key={tab.key}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                accessibilityLabel={tab.a11y}
                onPress={() => {
                  Keyboard.dismiss();
                  setSegment(tab.key);
                }}
                hitSlop={{ top: 6, bottom: 4, left: 10, right: 10 }}
                style={{
                  alignItems: "center",
                  paddingHorizontal: 6,
                  paddingTop: 6,
                  paddingBottom: 9,
                  position: "relative",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text
                    style={{
                      fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 14,
                      color: selected ? p.ink : p.muted,
                    }}
                  >
                    {tab.label}
                  </Text>
                  {showNeedsDot ? (
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotBlocked }} />
                  ) : null}
                  {showTeaBadge ? (
                    <View
                      style={{
                        minWidth: 16,
                        height: 16,
                        borderRadius: 8,
                        backgroundColor: p.primary,
                        alignItems: "center",
                        justifyContent: "center",
                        paddingHorizontal: 4,
                      }}
                    >
                      <Text style={{ color: p.onPrimary, fontSize: 10, fontFamily: fonts.monoBold }}>
                        {teaUnread > 99 ? "99+" : String(teaUnread)}
                      </Text>
                    </View>
                  ) : null}
                </View>
                {selected ? (
                  <View
                    style={{
                      position: "absolute",
                      left: 2,
                      right: 2,
                      bottom: 0,
                      height: 2,
                      borderRadius: 1,
                      backgroundColor: p.primary,
                    }}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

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
          items={items}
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
        <MobileProjectOverviewStrip palette={p} inlineItems={items} padLeft={padLeft} padRight={padRight} onEnterProject={() => router.navigate("/agents")} />
        <AssistantChatBody
          listRef={list}
          atBottomRef={atBottomRef}
          scopeKey={server ?? "default"}
          chatVisible={segment === "chat" && focused}
          sendScrollSeq={sendScrollSeq}
          items={items}
          loaded={loaded}
          busy={busy}
          busyLabel={busyLabel}
          voice={voice || isMockServer(server)}
          companionName={assistantName}
          mood={currentMood}
          padLeft={padLeft}
          padRight={padRight}
          onPickSuggestion={handlePickSuggestion}
          onOpenPicker={handleOpenPicker}
          onOpenTask={() => setSegment("routines")}
          onPrefillReply={handlePrefillReply}
          onError={setToast}
        />

        {inCall && !callOpen ? <CallBar name={assistantName} onExpand={() => setCallOpen(true)} /> : null}
        <AssistantComposerSlot
          companionName={assistantName}
          onSend={send}
          onStop={handleStopTurn}
          onCall={() => void call_()}
          onError={setToast}
          busy={busy}
          sending={sending}
          voice={voice || isMockServer(server)}
          inCall={inCall}
        />
      </PocketKeyboardAvoidingView>

      {inCall && callOpen ? <CallScreen boundary={asstBoundary} name={assistantName} onMinimize={foldCall} /> : null}

      {showReminders ? (
        <RemindersSheet visible reminders={reminders} name={assistantName} onDismiss={() => setShowReminders(false)} />
      ) : null}
      {pickerOpen ? (
        <CompanionPickerSheet visible mood={currentMood} onDismiss={() => setPickerOpen(false)} />
      ) : null}

      <PocketToast
        visible={!!toast || !!callMessage}
        message={toast ?? callMessage}
        tone={!toast && (callMessage === "挂断了" || callMessage === "通话结束了") ? "hangup" : "error"}
        bottom={asstBoundary.toastBottomOffset}
        onDismiss={() => (toast ? setToast(null) : dismissCallMessage())}
      />
    </PageBackground>
  );
}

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
  lastConversationRole,
  lastConversationText,
  lastNoticeText,
  statusHint,
  onPress,
}: {
  baseMood: MobileCompanionMood;
  busy: boolean;
  busyLabel: string | null;
  blockedCount: number;
  hasError: boolean;
  lastConversationRole: "user" | "assistant" | null;
  lastConversationText: string | null;
  lastNoticeText: string | null;
  statusHint: string | null;
  onPress: () => void;
}) {
  const p = usePalette();
  const draft = useAssistantDraft((s) => s.draft);
  const hasDraft = draft.trim().length > 0;
  const mood = useMemo(
    () =>
      hasDraft
        ? deriveMobileCompanionMood({
            busy,
            busyLabel,
            userTyping: true,
            draftText: draft,
            blockedCount,
            hasError,
            lastConversationRole,
            lastConversationText,
            lastNoticeText,
          })
        : baseMood,
    [baseMood, blockedCount, busy, busyLabel, draft, hasDraft, hasError, lastConversationRole, lastConversationText, lastNoticeText],
  );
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
  items,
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
  onError,
}: {
  listRef: React.RefObject<FlatList<QuietNoticeGroupEntry<AssistantItem>> | null>;
  atBottomRef: React.MutableRefObject<boolean>;
  heroScroll?: ReturnType<typeof createHeroScroll>;
  scopeKey: string;
  chatVisible: boolean;
  sendScrollSeq: number;
  items: readonly AssistantItem[];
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
  onError: (msg: string) => void;
}) {
  const onOpenTaskRef = useRef(onOpenTask);
  onOpenTaskRef.current = onOpenTask;
  const stableOnOpenTask = useCallback((taskId?: string) => onOpenTaskRef.current?.(taskId), []);
  const p = usePalette();
  const [arrivalTracker] = useState(() => createLiveArrivalTracker(scopeKey));
  const scrollFlowRef = useRef<MobileChatScrollFlowState>(createChatScrollFlowState());
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const lastHandledSendSeqRef = useRef(0);

  const syncScrollFlow = useCallback((next: MobileChatScrollFlowState) => {
    if (next === scrollFlowRef.current) return;
    scrollFlowRef.current = next;
    heroScroll?.update(next.scrollOffsetY);
    atBottomRef.current = next.stickToBottom;
    setShowJumpToLatest((prev) => (prev === next.showJumpToLatest ? prev : next.showJumpToLatest));
  }, [atBottomRef, heroScroll]);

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

  const streamingTailId = useMemo(() => {
    if (!busy || items.length === 0) return null;
    const tail = items[items.length - 1]!;
    return tail.role === "assistant" && !tail.error && !tail.action && tail.via !== "voice" ? tail.id : null;
  }, [busy, items]);

  const data = useMemo(() => [...groupQuietBackgroundNotices(items)].reverse(), [items]);
  const contentStyle = useMemo(
    () => ({
      paddingLeft: padLeft,
      paddingRight: padRight,
      paddingVertical: space.md,
      flexGrow: 1,
    }),
    [padLeft, padRight],
  );
  const latestOwnsLiveProgress = useMemo(() => {
    if (!busy || items.length === 0) return false;
    const tail = items[items.length - 1]!;
    if (!resolveMobileAssistantTurnActive(tail, { busy, isLatestPending: true })) return false;
    return Boolean(
      tail.streaming ||
      tail.thinkingStreaming ||
      tail.thinking?.trim() ||
      (tail.traceSteps?.length ?? 0) > 0 ||
      (tail.steps?.length ?? 0) > 0 ||
      tail.text.length === 0,
    );
  }, [busy, items]);
  const showStandaloneThinking = busy && !latestOwnsLiveProgress;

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
    if (hasMeaningfulLayoutHeightChange(scrollFlowRef.current.viewportHeight, nextHeight)) syncScrollFlow(reduceChatScrollMetrics(scrollFlowRef.current, { offsetY: scrollFlowRef.current.scrollOffsetY, viewportHeight: nextHeight }));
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
      const isTurnActive = resolveMobileAssistantTurnActive(it, { busy, isLatestPending: Boolean(streamingTailId && it.id === streamingTailId) });
      return (
        <Bubble item={it} streaming={isTurnActive} busyLabel={isTurnActive ? busyLabel : null} freshLive={Boolean(freshLiveIds?.has(it.id))} streamKey={`${scopeKey}:${renderKey}`} onOpenTask={onOpenTask ? stableOnOpenTask : undefined} onPrefillReply={onPrefillReply} onError={onError} />
      );
    },
    [busy, busyLabel, freshLiveIds, onError, Boolean(onOpenTask), onPrefillReply, scopeKey, stableOnOpenTask, streamingTailId],
  );
  const renderItem = useCallback(
    ({ item }: { item: QuietNoticeGroupEntry<AssistantItem> }) =>
      item.kind === "quiet_group" ? (
        <MobileQuietBackgroundNoticeGroup items={item.items} palette={p} renderItem={renderSingleItem} />
      ) : (
        renderSingleItem(item.item)
      ),
    [p, renderSingleItem],
  );
  const keyExtractor = useCallback(
    (item: QuietNoticeGroupEntry<AssistantItem>) =>
      item.kind === "quiet_group" ? item.key : getAssistantItemRenderKey(item.item),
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
      {showJumpToLatest ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="到最新"
          onPress={handleJumpToLatest}
          hitSlop={6}
          style={({ pressed }) => ({
            position: "absolute",
            right: padRight,
            bottom: space.sm,
            height: ASSISTANT_JUMP_LATEST_PILL_HEIGHT,
            paddingHorizontal: ASSISTANT_JUMP_LATEST_PILL_PAD_X,
            borderRadius: radius.pill,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            shadowColor: p.shadow,
            shadowOpacity: p.dark ? 0.22 : 0.08,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 2 },
            elevation: p.dark ? 0 : 2,
          })}
        >
          <MaterialCommunityIcons name="arrow-down" size={ASSISTANT_JUMP_LATEST_ICON_SIZE} color={p.ink} />
          <Text style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>到最新</Text>
        </Pressable>
      ) : null}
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
  items,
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
  items: readonly AssistantItem[];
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
  busyLabel = null,
  startedAt,
}: {
  steps: readonly string[];
  traceSteps?: readonly AssistantTraceStep[];
  thinking?: string;
  isTurnActive?: boolean;
  busyLabel?: string | null;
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
  const isLive = Boolean(timeline.runningToolTitle || timeline.hasRunningThinking || isTurnActive);
  const planningLabel = useMemo(
    () => normalizeMobileLivePhaseLabel(busyLabel, DEFAULT_MOBILE_LIVE_PLANNING_LABEL),
    [busyLabel],
  );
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

  const latestThinkingPreview = useMemo(() => {
    for (let i = timeline.entries.length - 1; i >= 0; i -= 1) {
      const entry = timeline.entries[i]!;
      if (entry.kind === "thinking" && entry.preview) return entry.preview;
    }
    return (thinking ?? "").trim().slice(0, 48);
  }, [thinking, timeline.entries]);

  const trimmedThinkingPreview = latestThinkingPreview.trim().slice(0, 48);
  const summary = useMemo(
    () =>
      timeline.toolCount > 0
        ? formatMobileExecStepsSummary(timeline.toolLabels, {
            isTurnActive,
            runningTitle: timeline.runningToolTitle,
            busyLabel,
            totalCount: timeline.toolCount,
          })
        : isTurnActive
          ? trimmedThinkingPreview
            ? `思考中… · ${trimmedThinkingPreview}`
            : "思考中…"
          : trimmedThinkingPreview
            ? `思考过程 · ${trimmedThinkingPreview}`
            : "思考过程",
    [busyLabel, isTurnActive, timeline.runningToolTitle, timeline.toolCount, timeline.toolLabels, trimmedThinkingPreview],
  );

  if (timeline.entries.length === 0) return null;
  const totalDisplayedSteps = timeline.entries.length;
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

  const settledCollapsed = !isLive && !open;
  const settledFooterLabel = formatMobileExecFooterPhase({
    isTurnActive: false,
    hasRunningStep: false,
    totalCount: totalDisplayedSteps,
  });
  const livePresentation = resolveMobileExecLivePresentation({
    isLive,
    open,
    settledCollapsed,
    hasRunningThinking: timeline.hasRunningThinking,
    hasRunningTool: Boolean(timeline.runningToolTitle),
  });
  const headerSummary = resolveMobileExecHeaderSummary({
    isLive,
    open,
    hasLiveBodyIndicator: livePresentation.inlineElapsedOnRunningThinking || livePresentation.showFooter,
    toolCount: timeline.toolCount,
    summary,
  });
  const headerIcon = resolveMobileExecHeaderIcon({
    isLive, open, entries: timeline.entries, hasRunningThinking: timeline.hasRunningThinking,
    hasRunningTool: Boolean(timeline.runningToolTitle), liveShowFooter: livePresentation.showFooter, footerUsesSpinner: livePresentation.footerUsesSpinner,
  });

  return (
    <View style={{ alignSelf: "stretch", gap: 5 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={settledCollapsed ? `${headerSummary} · ${settledFooterLabel}` : headerSummary}
        onPress={() => {
          Haptics.selectionAsync().catch(() => undefined);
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
        {headerIcon.useSpinner ? (
          <ActivityIndicator size={12} color={p.accentText} />
        ) : (
          <MaterialCommunityIcons name={headerIcon.iconName} size={14} color={headerIcon.isError ? p.error : isLive ? p.ink : p.faint} />
        )}
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: isLive ? p.ink : p.muted,
            fontSize: 12.5,
            fontFamily: fonts.bodySemi,
          }}
        >
          {headerSummary}
        </Text>
        {settledCollapsed ? (
          <Text style={{ color: p.faint, fontSize: 11.5, fontFamily: fonts.body, flexShrink: 0 }}>
            {settledFooterLabel}
          </Text>
        ) : null}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>
      {open ? (
        <ScrollView
          ref={scrollRef}
          nestedScrollEnabled
          style={{ maxHeight: 240, marginLeft: 4 }}
          contentContainerStyle={{
            paddingLeft: 10,
            paddingVertical: 3,
            borderLeftWidth: 1.5,
            borderLeftColor: p.divider,
            gap: 5,
          }}
          onContentSizeChange={() => {
            if (isLive) scrollRef.current?.scrollToEnd({ animated: false });
          }}
        >
          {timeline.entries.map((entry) => {
            const isExpanded = expandedEntryIds.has(entry.id);
            if (entry.kind === "thinking") {
              const isRunningThinking = entry.status === "running";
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
                    {isRunningThinking && livePresentation.inlineElapsedOnRunningThinking ? (
                      <AssistantLiveElapsed active={isLive} startedAt={startedAt} color={p.faint} />
                    ) : null}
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
            const toolIcon = entry.iconName ?? classifyMobileToolIconName(entry.title);
            const toolPreview = formatMobileToolCompactPreview(entry.preview, entry.title);
            return (
              <View key={entry.id} style={{ gap: 3 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isExpanded }}
                  disabled={!entry.expandable}
                  onPress={() => {
                    if (entry.expandable) toggleEntryExpanded(entry.id);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    opacity: entry.expandable && pressed ? 0.65 : 1,
                  })}
                >
                  {entry.status === "running" ? (
                    <ActivityIndicator size={11} color={p.accentText} />
                  ) : (
                    <MaterialCommunityIcons
                      name={entry.status === "error" ? "alert-circle-outline" : toolIcon}
                      size={12.5}
                      color={entry.status === "error" ? p.error : p.faint}
                    />
                  )}
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color: entry.status === "running" ? p.ink : p.muted,
                      fontSize: 12,
                      lineHeight: 17,
                      fontFamily: entry.status === "running" ? fonts.bodySemi : fonts.body,
                    }}
                  >
                    {toolPreview ? `${entry.title} · ${toolPreview}` : entry.title}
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
                      paddingVertical: 3,
                      borderLeftWidth: 1.5,
                      borderLeftColor: p.divider,
                    }}
                  >
                    <Text style={{ color: p.faint, fontSize: 11.5, lineHeight: 16, fontFamily: fonts.body }}>
                      {entry.fullText}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      ) : null}
      {livePresentation.showFooter ? (
        <View
          accessibilityLiveRegion={isLive ? "polite" : "none"}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 2, paddingTop: 1 }}
        >
          {livePresentation.footerUsesSpinner ? (
            <ActivityIndicator size={11} color={p.accentText} />
          ) : (
            <MaterialCommunityIcons
              name={isLive ? headerIcon.iconName : "check-circle-outline"}
              size={13}
              color={isLive ? p.muted : p.faint}
            />
          )}
          {isLive ? (
            <AssistantLiveElapsed
              active={isLive}
              startedAt={startedAt}
              prefix={
                timeline.runningToolTitle
                  ? "调用工具中，用时 "
                  : timeline.showTailPlanning && planningLabel !== DEFAULT_MOBILE_LIVE_PLANNING_LABEL
                    ? `${planningLabel.replace(/[…\.]+$/, "")} · 用时 `
                    : "深度推演中，用时 "
              }
              suffix=" …"
              color={p.muted}
            />
          ) : (
            <Text style={{ color: p.faint, fontSize: 12, fontFamily: fonts.body }}>
              {settledFooterLabel}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
});

/** Isolated 1s elapsed timer leaf for live assistant turns (0 parent re-renders, pauses when backgrounded). */
const AssistantLiveElapsed = memo(function AssistantLiveElapsed({
  active,
  startedAt,
  prefix = "",
  suffix = "",
  color,
}: {
  active: boolean;
  startedAt?: number;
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
  onOpenTask,
  onPrefillReply,
  onError,
}: {
  item: AssistantItem;
  streaming?: boolean;
  busyLabel?: string | null;
  freshLive?: boolean;
  streamKey?: string;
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
  const { displayedText, isAnimating } = useSmoothStreamText(rawMarkdown, streaming && canSmoothStream, {
    animateFromStart: freshLive && canSmoothStream,
    allowDrainAfterStop: canSmoothStream,
    instant: !canSmoothStream,
    streamKey,
  });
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
  const [mediaLightbox, setMediaLightbox] = useState<MobileLightboxItem | null>(null);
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

  if (item.action) return <ActionCard item={item} onError={onError} />;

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
        <Meta item={item} />
        {mediaLightbox ? <MobileLightboxModal visible items={[mediaLightbox]} index={0} onClose={() => setMediaLightbox(null)} /> : null}
      </View>
    );
  }

  const isTurnActive = Boolean(streaming || resolveMobileAssistantTurnActive(item));
  const hasSteps = Boolean(
    item.thinking?.trim() || (item.traceSteps?.length ?? 0) > 0 || (item.steps?.length ?? 0) > 0,
  );
  const pluginSetupCard = readMobilePluginSetupCard(item);
  const hasVisibleBody = Boolean(item.text?.trim()) || Boolean(item.error) || (!hasSteps && !item.connectorSetupCard && !pluginSetupCard);
  const liveFooterLabel = normalizeMobileLivePhaseLabel(busyLabel, DEFAULT_MOBILE_LIVE_FOOTER_LABEL);

  return (
    <View
      style={{ alignSelf: "stretch", alignItems: "flex-start", gap: 5 }}
    >
      {hasSteps ? (
        <AssistantExecChain
          steps={item.steps ?? []}
          traceSteps={item.traceSteps}
          thinking={item.thinking}
          isTurnActive={isTurnActive}
          busyLabel={busyLabel}
          startedAt={item.ts}
        />
      ) : null}
      {item.error ? (
        <View
          style={{
            alignSelf: "stretch",
            backgroundColor: p.errorContainer,
            borderWidth: 1,
            borderColor: p.errorBorder,
            borderRadius: radius.md,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <Text style={{ color: p.error, fontSize: 14.5 * scale, lineHeight: 21 * scale }}>{item.text || "出错了"}</Text>
        </View>
      ) : hasVisibleBody ? (
        <View style={{ alignSelf: "stretch", paddingHorizontal: 2, paddingVertical: space.xxs }}>
          {item.via === "voice" ? (
            <Text style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{item.text}</Text>
          ) : mdSplit && mdSplit.stable ? (
            <>
              <StableAssistantMdBlock text={mdSplit.stable} styles={styles} />
              {mdSplit.tail ? <Md style={styles}>{mdSplit.tail}</Md> : null}
            </>
          ) : displayedText ? (
            <Md style={styles}>{displayedText}</Md>
          ) : (
            <Text style={{ color: p.faint, fontSize: 16 * scale, lineHeight: 24 * scale }}>…</Text>
          )}
        </View>
      ) : null}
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
      {isTurnActive ? (
        hasSteps ? null : (
          <View
            accessibilityLiveRegion="polite"
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 2, paddingTop: 1 }}
          >
            <ActivityIndicator size={11} color={p.muted} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>
              {liveFooterLabel}
            </Text>
            <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
            <AssistantLiveElapsed active={isTurnActive} startedAt={item.ts} />
          </View>
        )
      ) : (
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

const ACTION_STATE: Record<string, string> = { pending: "等你确认", running: "正在执行", done: "已完成", cancelled: "已取消", failed: "失败了", expired: "已作废", outcome_unknown: "结果待确认" };

/** One icon per kind of thing the assistant asks to do. */
const ACTION_ICONS: Record<AssistantAction["kind"], "send-outline" | "keyboard-outline" | "plus-circle-outline" | "stop-circle-outline" | "close-circle-outline" | "view-dashboard-outline" | "restore" | "tune-variant" | "shield-alert-outline"> = {
  send: "send-outline",
  keys: "keyboard-outline",
  create: "plus-circle-outline",
  interrupt: "stop-circle-outline",
  close: "close-circle-outline",
  herdr: "view-dashboard-outline",
  resume: "restore",
  set_model: "tune-variant",
  safety_boundary: "shield-alert-outline",
};

function ActionCard({ item, onError }: { item: AssistantItem; onError: (m: string) => void }) {
  const p = usePalette();
  const a = item.action!;
  const [working, setWorking] = useState<"confirm" | "cancel" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const pending = a.state === "pending";
  async function decide(d: "confirm" | "cancel") {
    setWorking(d);
    try {
      await decideAction(a.id, d);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setWorking(null);
    }
  }
  const icon = a.state === "outcome_unknown" ? "alert-circle-outline" : (ACTION_ICONS[a.kind] ?? "send-outline");
  const tone = a.state === "failed" || a.state === "outcome_unknown" ? p.error : a.state === "done" ? p.ink : pending ? p.accentText : p.faint;
  const send = a.kind === "send" && !!a.text;
  const who = a.agentName || a.agentTitle;
  const head = send && who ? `发给「${who}」` : a.summary;
  const where = send ? [a.deviceName, a.agentTitle && a.agentTitle !== who ? a.agentTitle : undefined].filter(Boolean).join(" · ") : "";
  const agent = a.agent ? findAgent(a.agent) : undefined;
  if (!pending) {
    const settledHead =
      a.kind === "send" && who
        ? a.state === "done" ? `已发给「${who}」`
          : a.state === "cancelled" ? `已取消发给「${who}」`
            : a.state === "failed" ? `发给「${who}」失败`
              : a.state === "outcome_unknown" ? `发给「${who}」结果待确认` : `发给「${who}」`
        : a.summary.replace(/\s+/g, " ").trim();
    const statusText = stateLine(a);
    const statusColor = a.state === "failed" || a.state === "outcome_unknown" ? p.error : p.faint;
    return (
      <View style={{ gap: 4, paddingVertical: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={`${settledHead}，${statusText}`}
            accessibilityHint={expanded ? "点按收起详情" : "点按展开详情"}
            onPress={() => setExpanded((v) => !v)}
            hitSlop={6}
            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <MaterialCommunityIcons name={icon} size={14} color={statusColor} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {settledHead}
            </Text>
            {statusText ? (
              <>
                <Text style={{ color: p.faint, fontSize: 12 }}>·</Text>
                <Text numberOfLines={1} style={{ color: statusColor, fontSize: 12 }}>
                  {statusText}
                </Text>
              </>
            ) : null}
            <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
          </Pressable>
          {agent ? <AgentLink agentKey={agent.key} compact /> : null}
        </View>
        {expanded ? (
          <View style={{ marginLeft: 8, paddingLeft: 10, paddingVertical: 4, borderLeftWidth: 1.5, borderLeftColor: p.divider, gap: 4 }}>
            <Text style={{ color: p.ink, fontSize: 12.5, lineHeight: 18 }}>{a.summary}</Text>
            {where ? <Text style={{ color: p.faint, fontSize: 12 }}>{where}</Text> : null}
            {send ? (
              <Text selectable style={{ color: p.muted, fontSize: 12.5, lineHeight: 19 }}>
                {a.text}
              </Text>
            ) : null}
            {a.said ? <SaidLine said={a.said} /> : null}
          </View>
        ) : null}
      </View>
    );
  }
  return (
    <Card style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2, borderWidth: pending ? 1.5 : 1, borderColor: pending ? p.accentBorder : p.divider }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <MaterialCommunityIcons name={icon} size={18} color={p.ink} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{head}</Text>
          {where ? (
            <Text numberOfLines={1} style={{ color: p.faint, fontSize: 12 }}>
              {where}
            </Text>
          ) : null}
        </View>
      </View>
      {send ? (
        <View style={{ backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, borderRadius: radius.sm, padding: space.sm }}>
          <Text selectable style={{ color: p.ink, lineHeight: 21 }}>
            {a.text}
          </Text>
        </View>
      ) : null}
      {send && a.said ? <SaidLine said={a.said} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: tone, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{stateLine(a)}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0, marginLeft: "auto" }}>
          <PocketButton size="sm" variant="ghost" disabled={!!working} loading={working === "cancel"} onPress={() => void decide("cancel")}>
            取消
          </PocketButton>
          <PocketButton size="sm" icon="check" disabled={!!working} loading={working === "confirm"} onPress={() => void decide("confirm")}>
            确认执行
          </PocketButton>
        </View>
      </View>
      {agent ? <AgentLink agentKey={agent.key} /> : null}
    </Card>
  );
}

function stateLine(a: AssistantAction): string {
  if (a.state === "pending" || !a.result) return ACTION_STATE[a.state] ?? "";
  return a.state === "done" ? a.result : `${ACTION_STATE[a.state]} · ${a.result}`;
}

/** The person's own words a relayed message was made from: one line, tap for all of it. */
function SaidLine({ said }: { said: string }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`你的原话：${said}`}
      accessibilityHint={open ? "点按收起" : "点按展开全文"}
      onPress={() => setOpen((v) => !v)}
      hitSlop={6}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, minHeight: 32, paddingHorizontal: 2, paddingTop: 2 }}
    >
      <MaterialCommunityIcons name="format-quote-open" size={15} color={p.faint} style={{ marginTop: 1 }} />
      <Text numberOfLines={open ? undefined : 1} style={{ flex: 1, color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
        你的原话：{said}
      </Text>
      <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.faint} />
    </Pressable>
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
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const empty = !value.trim() && pictures.length === 0;
  const metrics = computeComposerBarMetrics(width, textScale);
  const composerBoundary = useMobileBottomBoundary({ tabBarMode: mobileUiV3 ? "floating" : "docked", keyboardConsumedByAncestor: true, active: focused });
  const padLeft = horizontalPad(metrics.outerMargin, insets.left);
  const padRight = horizontalPad(metrics.outerMargin, insets.right);
  const handlePressSend = () => {
    inputRef.current?.blur?.();
    void onSend(value);
  };
  return (
    <View style={{ flexShrink: 0 }}>
      {pictures.length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: space.xs }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              gap: space.md,
              paddingLeft: padLeft,
              paddingRight: space.sm,
              paddingTop: 8,
              paddingBottom: 2,
            }}
            keyboardShouldPersistTaps="always"
          >
            {pictures.map((x, i) => (
              <View key={x.id} style={{ width: COMPOSER_THUMB_SIZE_PX, height: COMPOSER_THUMB_SIZE_PX }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`预览要发送的第 ${i + 1} 张图片`}
                  onPress={() => onPreviewPicture(i)}
                  style={({ pressed }) => ({ opacity: pressed ? 0.82 : 1 })}
                >
                  <Image
                    source={{ uri: `data:${x.mime};base64,${x.data}` }}
                    accessibilityLabel={`要发送的第 ${i + 1} 张图片`}
                    style={{
                      width: COMPOSER_THUMB_SIZE_PX,
                      height: COMPOSER_THUMB_SIZE_PX,
                      borderRadius: radius.sm,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  />
                </Pressable>
                <Pressable
                  onPress={() => onRemovePicture(x.id)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={`移除第 ${i + 1} 张图片`}
                  style={({ pressed }) => ({
                    position: "absolute",
                    top: -7,
                    right: -7,
                    width: COMPOSER_THUMB_REMOVE_SIZE_PX,
                    height: COMPOSER_THUMB_REMOVE_SIZE_PX,
                    borderRadius: COMPOSER_THUMB_REMOVE_SIZE_PX / 2,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? p.primaryPressed : p.primary,
                    borderWidth: 2,
                    borderColor: p.surface,
                  })}
                >
                  <MaterialCommunityIcons name="close" size={12} color={p.onPrimary} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
          <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 12, paddingRight: padRight }}>
            {`${pictures.length}/${MOBILE_ASSISTANT_MAX_IMAGES}`}
          </Text>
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
        <IconTile
          icon="image"
          size={metrics.actionHeight}
          disabled={!canAttach || picking || sending}
          onPress={onAttach}
          a11y="添加图片，和消息一起发给助理"
        />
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
    </View>
  );
}
