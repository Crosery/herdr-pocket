/**
 * Calm Single-Column Assistant & Multi-Bot Hub (Tab 2 `助理`).
 * - Single clean 52dp topbar: unified switcher pill (`[Avatar] 小羊 ⌄`) on left, Calendar / Memo / NeedsYou Bell
 *   (and conditional Quota alert dot only when exhausted/warn) on right.
 * - Zero multi-row telemetry HUD clutter, zero non-pink hardcoded palettes, zero duplicate settings gear.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, type Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ProjectBotOverviewEntry } from "@herdr-pocket/protocol";
import { useAssistant } from "../../lib/assistant";
import { horizontalPad } from "../../lib/layoutMetrics";
import { callUnderlayProps, solveMobileBottomBoundary } from "../../lib/mobileBottomBoundary";
import {
  countProjectBotNeedsYou,
  parseExperimentalAssistantActionSig,
  parseExperimentalAssistantLiveSummarySig,
  selectExperimentalAssistantActionSig,
  selectExperimentalAssistantLiveSummarySig,
} from "../../lib/experimentalRenderSelectors";
import { releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { isMobileAgentQuotaStuck } from "../../lib/mobileQuotaRecoveryClient";
import type { PhoneHeroProps } from "./PhoneAssistantHero";
import { selectConversation } from "./AssistantConversationStrip";
import { ExperimentalActiveRoomView } from "./ExperimentalActiveRoomView";
import { registerPocketSheetImporter, warmPocketSheetModule } from "./ExpSheet";
registerPocketSheetImporter(() => import("../pocket"));
import { ASSISTANT_ROOM_REPLY_MODES, ExperimentalTeamSheet } from "./ExperimentalTeamSheet";
import { ExperimentalNeedsYouSheet } from "./ExperimentalAssistantSheets";
import { MobileHeaderQuotaButton } from "../MobileHeaderQuotaButton";
import type { MobileTopicSwitchSheetProps } from "../MobileTopicSwitchSheet";
import {
  cancelPendingMobileMemoGraphReturn,
  consumeExplicitMobileMemoGraphReturn,
  registerMobileMemoGraphReturn,
  resolveMobileProjectSeatFingerprint,
  setPendingMobileMemoResume,
} from "../../lib/mobilePhoneMemoStore";
import { isMobileProjectBotDeleted } from "../../lib/mobileDeletionTombstones";
import type { MobileAssistantPhoneSheetProps } from "../MobileAssistantPhoneSheet";
import { MobileStandaloneMemoModal } from "../MobileStandaloneMemoModal";
import {
  consumePendingMobilePhoneLaunch,
  subscribePendingMobilePhoneLaunch,
} from "../MobileOnboardingPhoneCard";
import type { MobilePhoneLaunchTab } from "./MobileAssistantPartyRail";
import * as pocketMotion from "../../theme/pocketMotion";
import {
  loadMobileBotRooms,
  loadMobileNeedsYou,
  useMobileBotCollaboration,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { LIQUID_GLASS_METRICS } from "../../theme/glassTokens";
import { fonts, radius, space, type Palette } from "../../theme/tokens";
import { PocketGlassContainer, PocketGlassSurface } from "../PocketGlassSurface";

const HEADER_TOPIC_SWIPE_LEFT_MIN_DX = -28;
const HEADER_TOPIC_SWIPE_RATIO = 1.35;
const EMPTY_PROJECT_BOT_ENTRIES: readonly ProjectBotOverviewEntry[] = [];

function LazyTopicSheetHost({
  Sheet, palette, assistantName, statusLine, activeRoomId, renderMainAvatar, onSelectMain, onSelectDirectBot, onSelectRoom, onOpenCreateRoom, onDismiss,
}: {
  Sheet: ComponentType<MobileTopicSwitchSheetProps>;
  palette: Palette;
  assistantName: string;
  statusLine: string;
  activeRoomId: string | null;
  renderMainAvatar: (size: number) => ReactNode;
  onSelectMain: () => void;
  onSelectDirectBot: (botId: string, existingRoomId?: string) => void;
  onSelectRoom: (roomId: string) => void;
  onOpenCreateRoom: () => void;
  onDismiss: () => void;
}) {
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const projectList = useMobileProjectBots((s) => s.overview?.projects ?? EMPTY_PROJECT_BOT_ENTRIES);
  return (
    <Sheet visible palette={palette} assistantName={assistantName} statusLine={statusLine} activeRoomId={activeRoomId}
      projects={projectList} rooms={rooms} renderMainAvatar={renderMainAvatar}
      onSelectMain={onSelectMain} onSelectDirectBot={onSelectDirectBot} onSelectRoom={onSelectRoom}
      onOpenCreateRoom={onOpenCreateRoom} onDismiss={onDismiss} />
  );
}

export interface AssistantLiveStatusInput {
  pendingActionSummary?: string | null;
  blockedTitle?: string | null;
  busy: boolean;
  busyLabel?: string | null;
  workingCount: number;
  online: boolean;
}

/** 1-line prioritized live status: 等待确认 -> 需要输入 -> 正在执行 -> N 个会话运行中 -> 随时待命. */
export function resolveExperimentalAssistantStatusLine(input: AssistantLiveStatusInput): string {
  if (!input.online) return "等待重连…";
  if (input.pendingActionSummary) return `等待确认 · ${input.pendingActionSummary}`;
  if (input.blockedTitle) return `需要输入 · ${input.blockedTitle}`;
  if (input.busy) return `正在执行 · ${input.busyLabel && input.busyLabel !== "在想" ? input.busyLabel : "处理中"}`;
  if (input.workingCount > 0) return `${input.workingCount} 个会话运行中`;
  return "随时待命";
}

export const ExperimentalAssistantHub = memo(function ExperimentalAssistantHub({
  palette: p, assistantName, online, busy, busyLabel, coveredByCall = false,
  renderCompanion, renderChatBody, renderComposer, renderKeyboardAvoiding, renderMarkdown, onPrefillReply, onError, onSendFollowUp,
}: {
  palette: Palette;
  assistantName: string;
  online: boolean;
  busy: boolean;
  busyLabel: string | null;
  renderCompanion: PhoneHeroProps["renderCompanion"];
  heroScroll?: PhoneHeroProps["scroll"];
  coveredByCall?: boolean;
  renderChatBody: () => ReactNode;
  renderComposer: () => ReactNode;
  renderKeyboardAvoiding?: (children: ReactNode) => ReactNode;
  renderMarkdown?: (text: string) => ReactNode;
  onOpenPicker: () => void;
  onPrefillReply?: (prompt: string) => void;
  onError: (msg: string) => void;
  onSendFollowUp: (text: string) => Promise<boolean>;
}) {
  const insets = useSafeAreaInsets();
  const { height: winHeight } = useWindowDimensions();
  const focused = useIsFocused();
  const textScale = useSettings((s) => s.textScale);
  const roomPair = useSettings((s) => JSON.stringify([s.server, s.deviceId]));
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const liveSummarySig = useLive((s) => selectExperimentalAssistantLiveSummarySig(s.agents, s.devices));
  const quotaStuckCount = useLive((s) => {
    let n = 0;
    for (const hid in s.agents) {
      if (!s.devices[hid]?.online) continue;
      for (const a of s.agents[hid] ?? []) {
        if (isMobileAgentQuotaStuck(a, true)) n += 1;
      }
    }
    return n;
  });
  const actionSummarySig = useAssistant((s) => selectExperimentalAssistantActionSig(s.items));
  const projectNeedsYouCount = useMobileProjectBots((s) => countProjectBotNeedsYou(s.overview));
  const remoteNeedsYouCount = useMobileBotCollaboration((s) => (s.needsYou && !s.needsYou.fromFallback ? s.needsYou.items.length : null));
  const activeRoom = useMobileBotCollaboration((s) => (s.activeRoomId ? s.rooms.find((r) => r.roomId === s.activeRoomId) ?? null : null));

  const [teamSheetOpen, setTeamSheetOpen] = useState(false);
  const [topicSheetOpen, setTopicSheetOpen] = useState(false);
  const [TopicSheetComp, setTopicSheetComp] = useState<ComponentType<MobileTopicSwitchSheetProps> | null>(null);
  const [needsSheetOpen, setNeedsSheetOpen] = useState(false);
  const headerTouchRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!topicSheetOpen || TopicSheetComp) return;
    let alive = true;
    void import("../MobileTopicSwitchSheet").then((m) => { if (alive) setTopicSheetComp(() => m.MobileTopicSwitchSheet); }).catch(() => {});
    return () => { alive = false; };
  }, [TopicSheetComp, topicSheetOpen]);
  const [phoneLaunch, setPhoneLaunch] = useState<{ open: boolean; tab: MobilePhoneLaunchTab; assistantId: string; memoId?: string; expectedGenerationUid?: string }>({ open: false, tab: "messages", assistantId: "main" });
  const [standaloneMemoOpen, setStandaloneMemoOpen] = useState(false);
  type ExtendedPhoneSheetProps = MobileAssistantPhoneSheetProps & { initialTab?: MobilePhoneLaunchTab; initialAssistantId?: string; initialMemoId?: string };
  const [PhoneSheetComp, setPhoneSheetComp] = useState<ComponentType<ExtendedPhoneSheetProps> | null>(null);
  const [followUpQueue, setFollowUpQueue] = useState<Array<{ id: string; text: string }>>([]);
  const reducedMotion = typeof pocketMotion.useReducedMotionFlag === "function" ? pocketMotion.useReducedMotionFlag() : true;
  const openPhoneSheet = useCallback((opts?: { tab?: MobilePhoneLaunchTab; assistantId?: string }) => {
    pocketMotion.triggerCommitHaptic?.(reducedMotion);
    cancelPendingMobileMemoGraphReturn();
    setPhoneLaunch({ open: true, tab: opts?.tab ?? "messages", assistantId: opts?.assistantId ?? "main" });
  }, [reducedMotion]);
  const closePhoneSheet = useCallback(() => setPhoneLaunch((prev) => ({ ...prev, open: false })), []);
  useEffect(() => {
    if (!phoneLaunch.open || PhoneSheetComp) return;
    let alive = true;
    void import("../MobileAssistantPhoneSheet").then((m) => { if (alive) setPhoneSheetComp(() => m.MobileAssistantPhoneSheet as ComponentType<ExtendedPhoneSheetProps>); }).catch(() => {});
    return () => { alive = false; };
  }, [phoneLaunch.open, PhoneSheetComp]);

  useEffect(() => subscribePendingMobilePhoneLaunch(() => {
    const req = consumePendingMobilePhoneLaunch();
    if (req) setPhoneLaunch({ open: true, tab: req.tab, assistantId: req.assistantId ?? "main" });
  }), []);

  const prevFocusedRef = useRef(focused);
  useEffect(() => {
    const justRefocused = focused && !prevFocusedRef.current;
    prevFocusedRef.current = focused;
    if (!justRefocused) return;
    const ret = consumeExplicitMobileMemoGraphReturn({
      resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted),
    });
    if (!ret) return;
    setPendingMobileMemoResume(ret.assistantId, ret.memoId);
    if (ret.fromPhone) setPhoneLaunch({ open: true, tab: "memo", assistantId: ret.assistantId, expectedGenerationUid: ret.generationUid });
    else setStandaloneMemoOpen(true);
  }, [focused]);

  useEffect(() => {
    if (!focused) return;
    releaseAgentOpenGuard();
    void warmPocketSheetModule();
    void loadMobileNeedsYou();
    void loadMobileBotRooms();
    void loadMobileProjectBotOverview();
    const pendingPhone = consumePendingMobilePhoneLaunch();
    if (pendingPhone) {
      setPhoneLaunch({ open: true, tab: pendingPhone.tab, assistantId: pendingPhone.assistantId ?? "main" });
    }
  }, [focused, online]);

  useEffect(() => {
    if (busy || followUpQueue.length === 0) return;
    const [next, ...rest] = followUpQueue;
    if (!next) return;
    setFollowUpQueue(rest);
    void onSendFollowUp(next.text);
  }, [busy, followUpQueue, onSendFollowUp]);

  const liveSummary = useMemo(() => parseExperimentalAssistantLiveSummarySig(liveSummarySig), [liveSummarySig]);
  const actionSummary = useMemo(() => parseExperimentalAssistantActionSig(actionSummarySig), [actionSummarySig]);
  const needsYouCount = remoteNeedsYouCount ?? (liveSummary.blockedRawCount + actionSummary.pendingCount + projectNeedsYouCount);

  const statusLine = useMemo(() => resolveExperimentalAssistantStatusLine({
    pendingActionSummary: actionSummary.firstPendingSummary,
    blockedTitle: liveSummary.firstBlockedTitle,
    busy, busyLabel, workingCount: liveSummary.workingCount, online,
  }), [actionSummary.firstPendingSummary, busy, busyLabel, liveSummary.firstBlockedTitle, liveSummary.workingCount, online]);

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const roomBoundary = useMemo(
    () =>
      solveMobileBottomBoundary({
        platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web",
        windowHeight: winHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: "floating",
        keyboardOpen: focused && keyboardOpen,
        keyboardHeight,
        keyboardScreenY,
        keyboardConsumedByAncestor: Boolean(renderKeyboardAvoiding),
      }),
    [focused, insets.bottom, keyboardHeight, keyboardOpen, keyboardScreenY, renderKeyboardAvoiding, winHeight],
  );
  const wrapKeyboardAvoiding = (children: ReactNode) =>
    renderKeyboardAvoiding ? renderKeyboardAvoiding(children) : <View style={{ flex: 1 }}>{children}</View>;

  const dismissTeamSheet = useCallback(() => setTeamSheetOpen(false), []);
  const dismissNeedsSheet = useCallback(() => setNeedsSheetOpen(false), []);
  const { style: visibility, ...underlay } = callUnderlayProps(coveredByCall);

  return (
    <View testID="experimental-assistant-hub" {...underlay} style={[{ flex: 1, backgroundColor: p.page }, visibility]}>
      <View
        style={{
          paddingTop: insets.top + space.xs,
          paddingHorizontal: Math.max(padLeft, padRight),
          paddingBottom: space.xs,
        }}
      >
        <View
          style={styles.headerRow}
          onTouchStart={(e) => {
            const touch = e.nativeEvent;
            headerTouchRef.current = { x: touch.pageX, y: touch.pageY };
          }}
          onTouchEnd={(e) => {
            const start = headerTouchRef.current;
            headerTouchRef.current = null;
            if (!start) return;
            const dx = e.nativeEvent.pageX - start.x;
            const dy = e.nativeEvent.pageY - start.y;
            if (dx <= HEADER_TOPIC_SWIPE_LEFT_MIN_DX && Math.abs(dx) > Math.abs(dy) * HEADER_TOPIC_SWIPE_RATIO) {
              pocketMotion.triggerCommitHaptic?.(reducedMotion);
              setTopicSheetOpen(true);
            }
          }}
        >
          <PocketGlassSurface variant="control" interactive palette={p} borderRadius={radius.pill} style={{ flex: 1, minWidth: 0 }}>
            <Pressable
              testID="experimental-team-btn"
              accessibilityRole="button"
              accessibilityLabel={activeRoom ? `${activeRoom.name}，切换助理或房间` : `${assistantName}，${statusLine}，切换助理或房间`}
              onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setTeamSheetOpen(true); }}
              onLongPress={() => openPhoneSheet({ tab: "messages", assistantId: "main" })}
              style={({ pressed }) => [styles.switcherPill, { opacity: pressed ? 0.72 : 1 }]}
            >
              <View style={[styles.avatarRing, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
                {renderCompanion(28)}
                <View style={[styles.liveDot, { backgroundColor: online ? p.mint : p.faint, borderColor: p.page }]} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, color: p.ink }}>
                  {activeRoom ? activeRoom.name : assistantName}
                </Text>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                  {activeRoom
                    ? (activeRoom.kind === "direct"
                        ? activeRoom.topicName || "专项助理 · 一对一"
                        : `${activeRoom.memberBotIds.length} 位助理 · ${ASSISTANT_ROOM_REPLY_MODES.find((m) => m.value === activeRoom.replyMode)?.label ?? "主理人回复"}`)
                    : statusLine}
                </Text>
              </View>
              <MaterialCommunityIcons name="chevron-down" size={18} color={p.muted} />
            </Pressable>
          </PocketGlassSurface>

          <PocketGlassContainer spacing={LIQUID_GLASS_METRICS.headerContainerSpacing} style={styles.headerActions}>
            {quotaStuckCount > 0 ? <MobileHeaderQuotaButton palette={p} compact testID="experimental-assistant-quota-dot" /> : null}
            <PocketGlassSurface variant="control" interactive palette={p} borderRadius={20}>
              <Pressable
                testID="mobile-single-phone-entry-btn"
                accessibilityRole="button"
                accessibilityLabel={`打开 ${assistantName} 的随身手机`}
                onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); openPhoneSheet({ tab: "messages", assistantId: "main" }); }}
                style={({ pressed }) => [styles.iconActionBtn, { opacity: pressed ? 0.72 : 1 }]}
              >
                <MaterialCommunityIcons name="cellphone" size={19} color={p.ink} />
              </Pressable>
            </PocketGlassSurface>
            <PocketGlassSurface variant="control" interactive palette={p} borderRadius={20}>
              <Pressable
                testID="mobile-hub-open-calendar-btn"
                accessibilityRole="button"
                accessibilityLabel="日历与日程"
                onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); router.push("/calendar"); }}
                style={({ pressed }) => [styles.iconActionBtn, { opacity: pressed ? 0.72 : 1 }]}
              >
                <MaterialCommunityIcons name="calendar-month-outline" size={20} color={p.ink} />
              </Pressable>
            </PocketGlassSurface>
            <PocketGlassSurface variant="control" interactive palette={p} borderRadius={20}>
              <Pressable
                testID="mobile-hub-open-memo-btn"
                accessibilityRole="button"
                accessibilityLabel="备忘录"
                onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setStandaloneMemoOpen(true); }}
                style={({ pressed }) => [styles.iconActionBtn, { opacity: pressed ? 0.72 : 1 }]}
              >
                <MaterialCommunityIcons name="notebook-edit-outline" size={20} color={p.ink} />
              </Pressable>
            </PocketGlassSurface>
            <PocketGlassSurface variant="control" interactive active={needsYouCount > 0} palette={p} borderRadius={20}>
              <Pressable
                testID="experimental-needs-bell-btn"
                accessibilityRole="button"
                accessibilityLabel={`需要你，${needsYouCount} 项待处理，${statusLine}`}
                onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setNeedsSheetOpen(true); }}
                style={({ pressed }) => [styles.iconActionBtn, { opacity: pressed ? 0.72 : 1 }]}
              >
                <MaterialCommunityIcons name={needsYouCount > 0 ? "bell-ring-outline" : "bell-outline"} size={20} color={needsYouCount > 0 ? p.accentText : p.ink} />
                {needsYouCount > 0 ? <View testID="experimental-needs-bell-dot" style={[styles.bellDot, { backgroundColor: p.primary, borderColor: p.page }]} /> : null}
              </Pressable>
            </PocketGlassSurface>
          </PocketGlassContainer>
        </View>
      </View>

      {activeRoom ? (
        <ExperimentalActiveRoomView key={`${roomPair}:${activeRoom.roomId}`} pairingScope={roomPair}
          palette={p}
          assistantName={assistantName}
          activeRoom={activeRoom}
          focused={focused}
          padLeft={padLeft}
          scale={scale}
          composerBottomMargin={roomBoundary.composerBottomMargin}
          maxComposerInputHeight={roomBoundary.maxComposerInputHeight}
          renderKeyboardAvoiding={renderKeyboardAvoiding}
          renderMarkdown={renderMarkdown}
          onError={onError}
        />
      ) : (
        wrapKeyboardAvoiding(
          <>
            {renderChatBody()}
            {followUpQueue.length > 0 ? (
              <View style={{ paddingHorizontal: padLeft, paddingBottom: 4, gap: 4 }}>
                {followUpQueue.map((qItem) => (
                  <View key={qItem.id} style={[styles.queueItem, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
                    <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.accentText }}>待发送：{qItem.text}</Text>
                    <Pressable onPress={() => setFollowUpQueue((prev) => prev.filter((x) => x.id !== qItem.id))} hitSlop={8}>
                      <MaterialCommunityIcons name="close" size={14} color={p.accentText} />
                    </Pressable>
                  </View>
                ))}
              </View>
            ) : null}
            {renderComposer()}
          </>,
        )
      )}

      {phoneLaunch.open && PhoneSheetComp ? (
        <PhoneSheetComp
          visible
          palette={p}
          assistantName={assistantName}
          initialTab={phoneLaunch.tab}
          initialAssistantId={phoneLaunch.assistantId}
          expectedGenerationUid={phoneLaunch.expectedGenerationUid}
          onDismiss={closePhoneSheet}
          onOpenAdvancedMemories={(ctx) => {
            const aid = ctx?.assistantId || phoneLaunch.assistantId || "main";
            const aname = ctx?.assistantName || (aid === "main" ? assistantName : undefined);
            registerMobileMemoGraphReturn({ assistantId: aid, memoId: ctx?.memoId, fromPhone: true, generationUid: ctx?.generationUid, seatFingerprint: resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted) });
            closePhoneSheet();
            const qs = new URLSearchParams({ fromMemo: "1", assistantId: aid, ...(aname ? { assistantName: aname } : {}) });
            router.push(`/assistant-config/memories?${qs.toString()}` as Href);
          }}
          onPromoteToMainChat={onSendFollowUp}
        />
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
          registerMobileMemoGraphReturn({ assistantId: aid, memoId: ctx?.memoId, fromPhone: false, seatFingerprint: resolveMobileProjectSeatFingerprint(aid, useMobileProjectBots.getState().overview?.projects, isMobileProjectBotDeleted) });
          setStandaloneMemoOpen(false);
          const qs = new URLSearchParams({ fromMemo: "1", assistantId: aid, ...(aname ? { assistantName: aname } : {}) });
          router.push(`/assistant-config/memories?${qs.toString()}` as Href);
        }}
      />
      {teamSheetOpen ? <ExperimentalTeamSheet key={roomPair} palette={p} assistantName={assistantName} activeRoomId={activeRoom?.roomId ?? null} renderCompanion={renderCompanion} onDismiss={dismissTeamSheet} onError={onError} /> : null}
      {topicSheetOpen && TopicSheetComp ? (
        <LazyTopicSheetHost
          Sheet={TopicSheetComp}
          palette={p}
          assistantName={assistantName}
          statusLine={statusLine}
          activeRoomId={activeRoom?.roomId ?? null}
          renderMainAvatar={renderCompanion}
          onSelectMain={() => useMobileBotCollaboration.getState().setActiveRoomId(null)}
          onSelectDirectBot={(botId, roomId) => void selectConversation(botId, onError, roomId)}
          onSelectRoom={(roomId) => useMobileBotCollaboration.getState().setActiveRoomId(roomId)}
          onOpenCreateRoom={() => setTeamSheetOpen(true)}
          onDismiss={() => setTopicSheetOpen(false)}
        />
      ) : null}
      {needsSheetOpen ? <ExperimentalNeedsYouSheet palette={p} onDismiss={dismissNeedsSheet} onError={onError} onPrefillReply={onPrefillReply} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 52, gap: 8 },
  switcherPill: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill },
  avatarRing: { width: 32, height: 32, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", position: "relative" },
  liveDot: { position: "absolute", right: -1, bottom: -1, width: 9, height: 9, borderRadius: 5, borderWidth: 1.5 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  iconActionBtn: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", position: "relative" },
  bellDot: { position: "absolute", right: 8, top: 8, width: 8, height: 8, borderRadius: 4, borderWidth: 1.5 },
  queueItem: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
});
