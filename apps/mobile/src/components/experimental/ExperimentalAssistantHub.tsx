/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub (Tab 2 `助理`).
 * - The portrait is the center; workspace, team, attention and settings have their own touch areas.
 * - Zero detached project-manager banner inside chat stream; supports Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`).
 * - Header subscribes ONLY to narrow primitive summary selectors while closed sheets and active room views mount lazily,
 *   shielding `renderChatBody()` / `<AssistantChatBody>` from volatile agent heartbeats and assistant streaming churn.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, type Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, ProjectBotOverviewEntry } from "@herdr-pocket/protocol";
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
import { openAgentGuarded, releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { HERO_LAYOUT_HEIGHT_DP } from "../../lib/mobileScrollStability";
import type { PhoneHeroProps } from "./PhoneAssistantHero";
import { AssistantConversationStrip, selectConversation } from "./AssistantConversationStrip";
import { ExperimentalActiveRoomView } from "./ExperimentalActiveRoomView";
import { registerPocketSheetImporter, warmPocketSheetModule } from "./ExpSheet";
registerPocketSheetImporter(() => import("../pocket"));
import { ASSISTANT_ROOM_REPLY_MODES, ExperimentalTeamSheet } from "./ExperimentalTeamSheet";
import {
  ExperimentalNeedsYouSheet,
  ExperimentalWorkspaceSheet,
  type WorkspaceTab,
} from "./ExperimentalAssistantSheets";
import { MobileHeaderQuotaButton } from "../MobileHeaderQuotaButton";
import type { MobileTopicSwitchSheetProps } from "../MobileTopicSwitchSheet";
import { cancelPendingMobileMemoGraphReturn, consumeExplicitMobileMemoGraphReturn, registerMobileMemoGraphReturn, resolveMobileProjectSeatFingerprint, setPendingMobileMemoResume } from "../../lib/mobilePhoneMemoStore";
import { isMobileProjectBotDeleted } from "../../lib/mobileDeletionTombstones";
import type { MobileAssistantPhoneSheetProps } from "../MobileAssistantPhoneSheet";
import { MobileStandaloneMemoModal } from "../MobileStandaloneMemoModal";
import {
  MobileSinglePhoneEntryButton,
  consumePendingMobilePhoneLaunch,
  subscribePendingMobilePhoneLaunch,
} from "../MobileOnboardingPhoneCard";
import {
  resolveMobileHudBeacon,
  type MobilePhoneLaunchTab,
} from "./MobileAssistantPartyRail";
import {
  RadioTelemetryBar,
  TacticalInstrumentKey,
  resolveRadioHudPalette,
} from "./MobileHudChrome";
import * as pocketMotion from "../../theme/pocketMotion";
import {
  loadMobileBotRooms,
  loadMobileNeedsYou,
  useMobileBotCollaboration,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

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

// Keep the composer interactive on first paint. Load the motion and editor stack
// independently, retaining the ordinary portrait picker if a chunk cannot load.
let loadedHero: ComponentType<PhoneHeroProps> | null = null;
function HeaderPortrait({ fallback, ...props }: PhoneHeroProps & { fallback: () => void }) {
  const [Hero, setHero] = useState(() => loadedHero);
  useEffect(() => {
    if (Hero) return;
    let mounted = true;
    void import("./PhoneAssistantHero").then(module => {
      loadedHero = module.PhoneAssistantHero;
      if (mounted) setHero(() => module.PhoneAssistantHero);
    }).catch(() => { /* The static control still opens the standard picker. */ });
    return () => { mounted = false; };
  }, [Hero]);
  return Hero ? <Hero {...props} /> : (
    <Pressable accessibilityRole="button" accessibilityLabel={`切换${props.name}的形象`} onPress={fallback} style={styles.heroFrame}>
      {props.renderCompanion(HERO_LAYOUT_HEIGHT_DP)}
    </Pressable>
  );
}

export const ExperimentalAssistantHub = memo(function ExperimentalAssistantHub({
  palette: p, assistantName, online, busy, busyLabel, coveredByCall = false,
  renderCompanion, heroScroll, renderChatBody, renderComposer, renderKeyboardAvoiding, renderMarkdown, onOpenPicker, onPrefillReply, onError, onSendFollowUp,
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
  /** Single keyboard-avoidance wrapper owning BOTH body + composer (and activeRoom) so composer is never buried. */
  renderKeyboardAvoiding?: (children: ReactNode) => ReactNode;
  /** Optional rich Markdown renderer for frameless multi-bot room replies. */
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
  const actionSummarySig = useAssistant((s) => selectExperimentalAssistantActionSig(s.items));
  const projectNeedsYouCount = useMobileProjectBots((s) => countProjectBotNeedsYou(s.overview));
  const projectBotsCount = useMobileProjectBots((s) => s.overview?.projects?.length ?? 0);
  const remoteNeedsYouCount = useMobileBotCollaboration((s) => (s.needsYou && !s.needsYou.fromFallback ? s.needsYou.items.length : null));
  const activeRoom = useMobileBotCollaboration((s) => (s.activeRoomId ? s.rooms.find((r) => r.roomId === s.activeRoomId) ?? null : null));

  const [teamSheetOpen, setTeamSheetOpen] = useState(false);
  const [topicSheetOpen, setTopicSheetOpen] = useState(false);
  const [TopicSheetComp, setTopicSheetComp] = useState<ComponentType<MobileTopicSwitchSheetProps> | null>(null);
  const [needsSheetOpen, setNeedsSheetOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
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
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("sessions");
  const [followUpQueue, setFollowUpQueue] = useState<Array<{ id: string; text: string }>>([]);
  const reducedMotion = typeof pocketMotion.useReducedMotionFlag === "function" ? pocketMotion.useReducedMotionFlag() : true;
  const radio = useMemo(() => resolveRadioHudPalette(p.dark), [p.dark]);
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
  const hudBeacon = useMemo(() => resolveMobileHudBeacon({
    online,
    urgent: Boolean(actionSummary.firstPendingSummary),
    waiting: Boolean(liveSummary.firstBlockedTitle),
    busy,
    workingCount: liveSummary.workingCount,
  }), [actionSummary.firstPendingSummary, busy, liveSummary.firstBlockedTitle, liveSummary.workingCount, online]);


  const workspace = `工作空间 · ${liveSummary.onlineHostsCount} 台电脑在线 · ${liveSummary.workingCount} 个运行中`;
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

  const openAgentRoute = useCallback((agent: Agent, tab: "chat" | "files" = "chat") => {
    setWorkspaceOpen(false);
    setNeedsSheetOpen(false);
    openAgentGuarded(router, { key: agent.key, tab });
  }, []);

  const dismissTeamSheet = useCallback(() => setTeamSheetOpen(false), []);
  const dismissNeedsSheet = useCallback(() => setNeedsSheetOpen(false), []);
  const dismissWorkspaceSheet = useCallback(() => setWorkspaceOpen(false), []);
  const { style: visibility, ...underlay } = callUnderlayProps(coveredByCall);

  return (
    <View testID="experimental-assistant-hub" {...underlay} style={[{ flex: 1, backgroundColor: p.page }, visibility]}>
      <View style={{ paddingTop: insets.top + space.xs, paddingHorizontal: Math.max(padLeft, padRight), paddingBottom: space.xs }}>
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
          <View style={styles.headerSide}>
            <TacticalInstrumentKey
              palette={radio} testID="experimental-team-btn" category="collab" icon={activeRoom ? "account-group" : "account-group-outline"}
              accessibilityLabel="团队与对话" active={Boolean(activeRoom)} reducedMotion={reducedMotion}
              onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setTeamSheetOpen(true); }}
            />
            <TacticalInstrumentKey
              palette={radio} testID="experimental-workspace-pill" category="workspace" icon="monitor" accessibilityLabel={workspace}
              liveDotColor={liveSummary.onlineHostsCount > 0 ? radio.signalCyan : null} reducedMotion={reducedMotion}
              onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setWorkspaceOpen(true); }}
            />
          </View>
          <View style={styles.centerCluster}>
            {activeRoom ? (
              <Pressable
                testID="experimental-topic-switch-trigger"
                accessibilityRole="button" accessibilityLabel={`${activeRoom.name}，切换话题或助理`}
                onPress={() => setTopicSheetOpen(true)}
                style={({ pressed }) => [styles.roomTitle, pressed && { opacity: .68 }]}
              >
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{activeRoom.name}</Text>
                <Text numberOfLines={1} style={{ fontSize: 11, color: p.muted }}>
                  {activeRoom.kind === "direct"
                    ? activeRoom.topicName || "一对一"
                    : `${activeRoom.memberBotIds.length} 位助理 · ${
                        ASSISTANT_ROOM_REPLY_MODES.find((m) => m.value === activeRoom.replyMode)?.label ?? "主理人回复"
                      }`}
                </Text>
              </Pressable>
            ) : (
              <HeaderPortrait
                name={assistantName} status={statusLine} workspace={workspace} fallback={onOpenPicker}
                scroll={heroScroll} renderCompanion={renderCompanion} compact={keyboardOpen}
                active={focused && !coveredByCall && !teamSheetOpen && !topicSheetOpen && !needsSheetOpen && !workspaceOpen && !phoneLaunch.open}
              />
            )}
          </View>
          <View style={[styles.headerSide, { justifyContent: "flex-end" }]}>
            <MobileHeaderQuotaButton palette={p} compact testID="experimental-assistant-quota-dot" />
            <TacticalInstrumentKey
              palette={radio} testID="experimental-needs-bell-btn" category="alert" icon={needsYouCount > 0 ? "bell-ring-outline" : "bell-outline"}
              accessibilityLabel={`需要你，${needsYouCount} 项待处理，${statusLine}`}
              alertColor={needsYouCount > 0 ? radio.signalOrange : null} alertDotTestID="experimental-needs-bell-dot"
              reducedMotion={reducedMotion} onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setNeedsSheetOpen(true); }}
            />
            <TacticalInstrumentKey
              palette={radio} testID="experimental-assistant-settings" category="settings" icon="cog-outline" accessibilityLabel="设置"
              reducedMotion={reducedMotion} onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); router.navigate("/(tabs)/settings"); }}
            />
          </View>
        </View>
        {projectBotsCount > 0 && !keyboardOpen && (!activeRoom || activeRoom.kind === "direct") ? (
          <AssistantConversationStrip key={roomPair} palette={p} name={assistantName}
            active={activeRoom?.directBotId ?? "main"} renderMain={renderCompanion}
            onMore={() => setTopicSheetOpen(true)} onError={onError} />
        ) : null}
        {!activeRoom && !keyboardOpen ? (
          <>
            <RadioTelemetryBar
              palette={radio} code={hudBeacon.code} kind={hudBeacon.kind}
              statusText={actionSummary.firstPendingSummary || liveSummary.firstBlockedTitle || !busy ? statusLine : hudBeacon.label}
              hostReadout={liveSummary.onlineHostsCount > 0 ? `${liveSummary.onlineHostsCount} 台在线` : "本机"}
              accessibilityLabel={needsYouCount > 0 ? `查看待处理事项：${statusLine}` : `打开工作空间：${workspace}`}
              onPress={() => {
                pocketMotion.triggerCommitHaptic?.(reducedMotion);
                if (needsYouCount > 0) setNeedsSheetOpen(true);
                else setWorkspaceOpen(true);
              }}
            />
            <View testID="mobile-party-hud-bar" style={{ marginTop: 6, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <MobileSinglePhoneEntryButton
                palette={p}
                assistantName={assistantName}
                assistantCount={1 + projectBotsCount}
                unreadCount={needsYouCount}
                onPress={() => openPhoneSheet({ tab: "messages", assistantId: "main" })}
              />
              <Pressable
                testID="mobile-hub-open-memo-btn"
                accessibilityRole="button"
                accessibilityLabel="备忘录"
                onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setStandaloneMemoOpen(true); }}
                hitSlop={6}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.divider })}
              >
                <MaterialCommunityIcons name="notebook-edit-outline" size={14} color={p.muted} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>备忘录</Text>
              </Pressable>
            </View>
          </>
        ) : null}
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
      {workspaceOpen ? <ExperimentalWorkspaceSheet palette={p} workspaceTab={workspaceTab} onSelectTab={setWorkspaceTab} onOpenAgent={openAgentRoute} onDismiss={dismissWorkspaceSheet} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", height: HERO_LAYOUT_HEIGHT_DP },
  heroFrame: { width: HERO_LAYOUT_HEIGHT_DP, height: HERO_LAYOUT_HEIGHT_DP, alignItems: "center", justifyContent: "center" },
  headerSide: { width: 108, flexDirection: "row", alignItems: "center", gap: 4 },
  centerCluster: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center" },
  roomTitle: { minHeight: 44, maxWidth: "100%", alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
  queueItem: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
});
