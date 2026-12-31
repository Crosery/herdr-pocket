/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub (Tab 2 `助理`).
 * - The portrait is the center; workspace, team, attention and settings have their own touch areas.
 * - Zero detached project-manager banner inside chat stream; supports Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`).
 * - Header subscribes ONLY to narrow primitive summary selectors while closed sheets and active room views mount lazily,
 *   shielding `renderChatBody()` / `<AssistantChatBody>` from volatile agent heartbeats and assistant streaming churn.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, type Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { resolveBotLinkedSpaces, type Agent, type CollabBotLinkedSpace, type ProjectBotOverviewEntry } from "@herdr-pocket/protocol";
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
import { ExperimentalActiveRoomView } from "./ExperimentalActiveRoomView";
import { MobilePhoneTeamRoomCreator, mobileRoomRosterKey } from "./mobilePhoneTeamRoomCreator";
import {
  ExperimentalNeedsYouSheet,
  ExperimentalWorkspaceSheet,
  type ExpPocketSheetProps,
  type WorkspaceTab,
} from "./ExperimentalAssistantSheets";
import type { MobileFeishuBotCardProps } from "../MobileFeishuBotCard";
import { MobileCollabBotLinkedSpaceChips, MobileCollabBotSpaceEditorCard, buildMobileLinkedSpaceSettingsPatch } from "../MobileCollabBotSpacePicker";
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
  type BotRoomReplyMode,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

const HEADER_TOPIC_SWIPE_LEFT_MIN_DX = -28;
const HEADER_TOPIC_SWIPE_RATIO = 1.35;
const EMPTY_PROJECT_BOT_ENTRIES: readonly ProjectBotOverviewEntry[] = [];

function LazyTopicSheetHost({
  Sheet,
  palette,
  assistantName,
  statusLine,
  activeRoomId,
  onSelectMain,
  onSelectDirectBot,
  onSelectRoom,
  onOpenCreateRoom,
  onDismiss,
}: {
  Sheet: ComponentType<MobileTopicSwitchSheetProps>;
  palette: Palette;
  assistantName: string;
  statusLine: string;
  activeRoomId: string | null;
  onSelectMain: () => void;
  onSelectDirectBot: (botId: string, existingRoomId?: string) => void;
  onSelectRoom: (roomId: string) => void;
  onOpenCreateRoom: () => void;
  onDismiss: () => void;
}) {
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const projectList = useMobileProjectBots((s) => s.overview?.projects ?? EMPTY_PROJECT_BOT_ENTRIES);
  return (
    <Sheet
      visible
      palette={palette}
      assistantName={assistantName}
      statusLine={statusLine}
      activeRoomId={activeRoomId}
      projects={projectList}
      rooms={rooms}
      onSelectMain={onSelectMain}
      onSelectDirectBot={onSelectDirectBot}
      onSelectRoom={onSelectRoom}
      onOpenCreateRoom={onOpenCreateRoom}
      onDismiss={onDismiss}
    />
  );
}

let cachedPocketSheet: ComponentType<ExpPocketSheetProps> | null = null;
let pocketSheetLoadPromise: Promise<ComponentType<ExpPocketSheetProps> | null> | null = null;

function warmPocketSheetModule(): Promise<ComponentType<ExpPocketSheetProps> | null> {
  if (cachedPocketSheet) return Promise.resolve(cachedPocketSheet);
  if (!pocketSheetLoadPromise) {
    pocketSheetLoadPromise = import("../pocket")
      .then((m) => {
        if (m?.PocketSheet) cachedPocketSheet = m.PocketSheet as ComponentType<ExpPocketSheetProps>;
        return cachedPocketSheet;
      })
      .catch(() => null);
  }
  return pocketSheetLoadPromise;
}

function ExpSheet({ palette: fallbackPalette, ...props }: ExpPocketSheetProps & { palette?: Palette }) {
  const [SheetImpl, setSheetImpl] = useState<ComponentType<ExpPocketSheetProps> | null>(() => cachedPocketSheet);
  useEffect(() => {
    if (!props.visible || SheetImpl) return;
    let alive = true;
    void warmPocketSheetModule().then((impl) => {
      if (alive && impl) setSheetImpl(() => impl);
    });
    return () => { alive = false; };
  }, [props.visible, SheetImpl]);
  if (!props.visible) return null;
  if (SheetImpl) return <SheetImpl {...props} />;
  return (
    <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, top: 0, justifyContent: "flex-end", zIndex: 40, backgroundColor: fallbackPalette?.scrim ?? "rgba(0, 0, 0, 0.45)" }}>
      <Pressable onPress={props.onDismiss} style={{ flex: 1 }} />
      <View style={{ maxHeight: "76%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.lg, backgroundColor: fallbackPalette?.surface ?? "#16171C", borderTopWidth: StyleSheet.hairlineWidth, borderColor: fallbackPalette?.divider ?? "#2A2D37" }}>
        {props.title ? <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, marginBottom: space.sm, color: fallbackPalette?.ink ?? "#F4F5F8" }}>{props.title}</Text> : null}
        <ScrollView keyboardShouldPersistTaps="handled">{props.children}</ScrollView>
      </View>
    </View>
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

const REPLY_MODES: ReadonlyArray<{ value: BotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主理人回复" },
  { value: "mentions", label: "点名回复" },
  { value: "all", label: "全员回复" },
];

const ExperimentalTeamSheet = memo(function ExperimentalTeamSheet({
  palette: p,
  assistantName,
  activeRoomId,
  renderCompanion,
  onDismiss,
  onError,
}: {
  palette: Palette;
  assistantName: string;
  activeRoomId: string | null;
  renderCompanion: PhoneHeroProps["renderCompanion"];
  onDismiss: () => void;
  onError: (msg: string) => void;
}) {
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [feishuBotId, setFeishuBotId] = useState<string | null>(null);
  const [spaceBotId, setSpaceBotId] = useState<string | null>(null);
  const jumpToLinkedSpace = (sp: CollabBotLinkedSpace) => {
    const st = useSettings.getState();
    st.set(buildMobileLinkedSpaceSettingsPatch(sp, st.hostFilter));
    onDismiss();
    router.navigate("/(tabs)/agents");
  };
  const [FeishuCardComp, setFeishuCardComp] = useState<ComponentType<MobileFeishuBotCardProps> | null>(null);
  useEffect(() => {
    if (!feishuBotId || FeishuCardComp) return;
    let alive = true;
    void import("../MobileFeishuBotCard").then((m) => { if (alive) setFeishuCardComp(() => m.MobileFeishuBotCard); }).catch(() => {});
    return () => { alive = false; };
  }, [feishuBotId, FeishuCardComp]);
  const projects = projectOverview?.projects ?? [];

  const bots = projects.map(e => e.bot);

  const renderCheckBadge = () => (
    <View style={[styles.teamCheckBadge, { backgroundColor: p.primary }]}>
      <MaterialCommunityIcons name="check" size={13} color={p.onPrimary} />
    </View>
  );

  return (
    <ExpSheet palette={p} visible onDismiss={onDismiss} title="团队与对话" sub="切换主助理、专职助理或多助理协作房间">
      <View testID="experimental-team-sheet-body" style={{ gap: 14 }}>
        {/* Inset Grouped Assistants section: main companion + specialist bots with real circular avatars */}
        <View style={{ gap: 6 }}>
          <Text style={[styles.teamSectionLabel, { color: p.faint }]}>助理</Text>
          <View style={[styles.teamGroupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <Pressable
              testID="experimental-team-main-row"
              accessibilityRole="button"
              accessibilityState={{ selected: !activeRoomId }}
              onPress={() => { useMobileBotCollaboration.getState().setActiveRoomId(null); onDismiss(); }}
              style={({ pressed }) => [
                styles.teamRow,
                { backgroundColor: !activeRoomId ? p.accentContainer : pressed ? p.surface3 : "transparent" },
              ]}
            >
              <View style={[styles.teamAvatarFrame, { backgroundColor: p.surface, borderColor: p.divider }]}>
                {renderCompanion(40)}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{assistantName}</Text>
                  <View style={[styles.teamRolePill, { backgroundColor: !activeRoomId ? p.surface : p.accentContainer }]}>
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>主助理</Text>
                  </View>
                </View>
                <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>日常规划、跨机调度与提醒</Text>
              </View>
              {!activeRoomId ? renderCheckBadge() : <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />}
            </Pressable>

            {projects.map((entry) => {
              const needsCount = entry.counts.needs_you ?? 0;
              const botAccent = entry.bot.color?.trim() || p.accentText;
              const monogram = entry.bot.name.trim().slice(0, 1) || "助";
              const subtitle = entry.bot.soulSummary?.trim() || "专职助理";
              const linkedSpaces = resolveBotLinkedSpaces(entry.bot);
              return (
                <View key={entry.bot.projectId}>
                  <View style={[styles.teamInsetDivider, { backgroundColor: p.divider }]} />
                  <Pressable
                    testID={`experimental-team-bot-${entry.bot.projectId}`}
                    accessibilityRole="button"
                    onPress={() => { onDismiss(); router.navigate("/(tabs)/agents"); }}
                    style={({ pressed }) => [styles.teamRow, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
                  >
                    <View style={[styles.teamAvatarFrame, { backgroundColor: p.surface, borderColor: botAccent }]}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: botAccent }}>{monogram}</Text>
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, color: p.ink }}>{entry.bot.name}</Text>
                      <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>{subtitle}</Text>
                    </View>
                    {needsCount > 0 ? (
                      <View testID={`experimental-team-bot-badge-${entry.bot.projectId}`} style={[styles.teamCountPill, { backgroundColor: p.accentContainer }]}>
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: p.accentText }}>{needsCount} 待处理</Text>
                      </View>
                    ) : null}
                    <Pressable
                      testID={`experimental-team-bot-spaces-${entry.bot.projectId}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${entry.bot.name} 关联空间`}
                      hitSlop={6}
                      onPress={() => setSpaceBotId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId))}
                      style={[styles.teamRolePill, { backgroundColor: spaceBotId === entry.bot.projectId ? p.primary : p.accentContainer }]}
                    >
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: spaceBotId === entry.bot.projectId ? p.onPrimary : p.accentText }}>
                        {linkedSpaces.length ? `空间 ${linkedSpaces.length}` : "空间"}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`experimental-team-bot-feishu-${entry.bot.projectId}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${entry.bot.name} 飞书机器人`}
                      hitSlop={6}
                      onPress={() => setFeishuBotId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId))}
                      style={[styles.teamRolePill, { backgroundColor: feishuBotId === entry.bot.projectId ? p.primary : p.accentContainer }]}
                    >
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: feishuBotId === entry.bot.projectId ? p.onPrimary : p.accentText }}>飞书</Text>
                    </Pressable>
                    <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                  </Pressable>
                  {linkedSpaces.length > 0 && spaceBotId !== entry.bot.projectId ? (
                    <View style={{ paddingLeft: 66, paddingRight: 14, paddingBottom: 9 }}>
                      <MobileCollabBotLinkedSpaceChips compact palette={p} spaces={linkedSpaces} onPressSpace={jumpToLinkedSpace} />
                    </View>
                  ) : null}
                  {spaceBotId === entry.bot.projectId ? (
                    <View style={{ paddingHorizontal: 12, paddingBottom: 12 }}>
                      <MobileCollabBotSpaceEditorCard bot={entry.bot} palette={p} onSaved={() => setSpaceBotId(null)} onCancel={() => setSpaceBotId(null)} />
                    </View>
                  ) : null}
                  {feishuBotId === entry.bot.projectId && FeishuCardComp ? (
                    <View style={{ paddingHorizontal: 12, paddingBottom: 12 }}>
                      <FeishuCardComp targetKind="project" botId={entry.bot.projectId} assistantName={entry.bot.name} assistantDesc={entry.bot.soulSummary} palette={p} />
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>

        {/* Inset Grouped Multi-Bot Rooms section */}
        {rooms.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.teamSectionLabel, { color: p.faint }]}>多助理协作房间</Text>
            <View style={[styles.teamGroupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              {rooms.map((room, idx) => {
                const isSelected = activeRoomId === room.roomId;
                const modeLabel = REPLY_MODES.find((m) => m.value === room.replyMode)?.label ?? "主理人回复";
                return (
                  <View key={room.roomId}>
                    {idx > 0 ? <View style={[styles.teamInsetDivider, { backgroundColor: p.divider }]} /> : null}
                    <Pressable
                      testID={`experimental-team-room-${room.roomId}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => { useMobileBotCollaboration.getState().setActiveRoomId(room.roomId); onDismiss(); }}
                      style={({ pressed }) => [
                        styles.teamRow,
                        { backgroundColor: isSelected ? p.accentContainer : pressed ? p.surface3 : "transparent" },
                      ]}
                    >
                      <View style={[styles.teamAvatarFrame, { backgroundColor: isSelected ? p.primary : p.surface, borderColor: isSelected ? p.primary : p.divider }]}>
                        <MaterialCommunityIcons name="account-group-outline" size={19} color={isSelected ? p.onPrimary : p.accentText} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, color: p.ink }}>{room.name}</Text>
                        <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>{room.memberBotIds.length} 位助理 · {modeLabel}</Text>
                      </View>
                      {isSelected ? renderCheckBadge() : <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Lightweight inline room creator or refined grouped action row */}
        {createRoomMode ? (
          <MobilePhoneTeamRoomCreator key={mobileRoomRosterKey(bots)} palette={p} bots={bots} modes={REPLY_MODES}
            onCancel={() => setCreateRoomMode(false)} onDismiss={onDismiss} onError={onError} />
        ) : (
          <Pressable
            testID="experimental-team-add-room"
            accessibilityRole="button"
            onPress={() => setCreateRoomMode(true)}
            style={({ pressed }) => [styles.teamActionRow, { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: p.divider }]}
          >
            <View style={[styles.teamAddBadge, { backgroundColor: p.accentContainer }]}>
              <MaterialCommunityIcons name="plus" size={18} color={p.accentText} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>新建多助理协作房间</Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>让多位专职助理在同一房间协同推进</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
          </Pressable>
        )}
      </View>
    </ExpSheet>
  );
});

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
                  {activeRoom.memberBotIds.length} 位助理 · {REPLY_MODES.find(m => m.value === activeRoom.replyMode)?.label ?? "主理人回复"}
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
        <ExperimentalActiveRoomView key={activeRoom.roomId} pairingScope={roomPair}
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
          onSelectMain={() => useMobileBotCollaboration.getState().setActiveRoomId(null)}
          onSelectDirectBot={(botId, existingRoomId) => {
            if (existingRoomId) useMobileBotCollaboration.getState().setActiveRoomId(existingRoomId);
            else openPhoneSheet({ tab: "messages", assistantId: botId });
          }}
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
  teamSectionLabel: { fontSize: 11.5, fontFamily: fonts.bodySemi, paddingHorizontal: 4, letterSpacing: 0.2 },
  teamGroupCard: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  teamRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 11, minHeight: 62 },
  teamInsetDivider: { height: StyleSheet.hairlineWidth, marginLeft: 66 },
  teamAvatarFrame: { width: 40, height: 40, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", overflow: "hidden", flexShrink: 0 },
  teamRolePill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, flexShrink: 0 },
  teamCountPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, flexShrink: 0 },
  teamCheckBadge: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  teamActionRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  teamAddBadge: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 },
});
