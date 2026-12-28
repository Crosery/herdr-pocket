/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub (Tab 2 `助理`).
 * - The portrait is the center; workspace, team, attention and settings have their own touch areas.
 * - Zero detached project-manager banner inside chat stream; supports Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`).
 * - Header subscribes ONLY to narrow primitive summary selectors while closed sheets and active room views mount lazily,
 *   shielding `renderChatBody()` / `<AssistantChatBody>` from volatile agent heartbeats and assistant streaming churn.
 */
import { memo, useCallback, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useIsFocused, type Href } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { decideAction, useAssistant } from "../../lib/assistant";
import { agentSpace, agentTitle, relTime } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
import { callUnderlayProps, solveMobileBottomBoundary } from "../../lib/mobileBottomBoundary";
import {
  countProjectBotNeedsYou,
  parseExperimentalAssistantActionSig,
  parseExperimentalAssistantLiveSummarySig,
  selectExperimentalAssistantActionSig,
  selectExperimentalAssistantLiveSummarySig,
} from "../../lib/experimentalRenderSelectors";
import { reviewSchedule } from "./useSessionInbox";
import { pendingSchedule, sessionPreview } from "../../lib/sessionAttention";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import { HERO_LAYOUT_HEIGHT_DP } from "../../lib/mobileScrollStability";
import type { PhoneHeroProps } from "./PhoneAssistantHero";
import { ExperimentalActiveRoomView } from "./ExperimentalActiveRoomView";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  buildLocalNeedsYouFallback,
  createMobileBotRoom,
  loadMobileBotRooms,
  loadMobileNeedsYou,
  useMobileBotCollaboration,
  type BotRoomReplyMode,
  type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { effectiveAgentStatus, fonts, radius, space, type Palette } from "../../theme/tokens";

type PocketSheetProps = { visible: boolean; onDismiss: () => void; title?: string; sub?: string; children: ReactNode };
let cachedPocketSheet: ComponentType<PocketSheetProps> | null = null;

function ExpSheet(props: PocketSheetProps) {
  const [SheetImpl, setSheetImpl] = useState<ComponentType<PocketSheetProps> | null>(() => cachedPocketSheet);
  useEffect(() => {
    if (!props.visible || SheetImpl) return;
    let alive = true;
    void import("../pocket").then((m) => {
      if (m?.PocketSheet) {
        cachedPocketSheet = m.PocketSheet as ComponentType<PocketSheetProps>;
        if (alive) setSheetImpl(() => cachedPocketSheet);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [props.visible, SheetImpl]);
  if (!props.visible) return null;
  if (SheetImpl) return <SheetImpl {...props} />;
  return (
    <View style={styles.fallbackSheet}>
      <Pressable onPress={props.onDismiss} style={{ flex: 1 }} />
      <View style={styles.fallbackSheetCard}>
        {props.title ? <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, marginBottom: space.sm }}>{props.title}</Text> : null}
        <ScrollView>{props.children}</ScrollView>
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
const WS_TABS = [
  { id: "sessions", label: "活跃会话" },
  { id: "browser", label: "浏览器" },
  { id: "desktop", label: "桌面" },
  { id: "files", label: "文件" },
] as const;
type WorkspaceTab = (typeof WS_TABS)[number]["id"];

const ExperimentalTeamSheet = memo(function ExperimentalTeamSheet({
  palette: p,
  assistantName,
  activeRoomId,
  onDismiss,
  onError,
}: {
  palette: Palette;
  assistantName: string;
  activeRoomId: string | null;
  onDismiss: () => void;
  onError: (msg: string) => void;
}) {
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [roomName, setRoomName] = useState("");
  const [roomReplyMode, setRoomReplyMode] = useState<BotRoomReplyMode>("lead");
  const [creatingRoom, setCreatingRoom] = useState(false);

  const handleCreateRoom = async () => {
    if (creatingRoom) return;
    setCreatingRoom(true);
    try {
      const members = (projectOverview?.projects.map((e) => e.bot.projectId) ?? []).slice(0, 3);
      await createMobileBotRoom({ name: roomName.trim() || "多助理协作室", memberBotIds: members, leadBotId: members[0] ?? "", replyMode: roomReplyMode });
      setRoomName("");
      setCreateRoomMode(false);
      onDismiss();
    } catch (err) {
      onError((err as Error).message || "创建房间失败");
    } finally {
      setCreatingRoom(false);
    }
  };

  return (
    <ExpSheet visible onDismiss={onDismiss} title="团队与对话" sub="切换主助理、专职助理或多助理协作房间">
      <View style={{ gap: space.sm }}>
        <Pressable onPress={() => { useMobileBotCollaboration.getState().setActiveRoomId(null); onDismiss(); }} style={[styles.sheetCard, { backgroundColor: !activeRoomId ? p.accentContainer : p.surface2, borderColor: !activeRoomId ? p.primary : p.divider }]}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{assistantName}（主助理）</Text>
            <Text style={{ fontSize: 12, color: p.muted }}>日常规划、跨机调度与提醒</Text>
          </View>
          {!activeRoomId ? <MaterialCommunityIcons name="check" size={18} color={p.primary} /> : null}
        </Pressable>
        {(projectOverview?.projects ?? []).map((entry) => (
          <Pressable key={entry.bot.projectId} onPress={() => { onDismiss(); router.navigate("/(tabs)/agents"); }} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{entry.bot.name}</Text>
              <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>专职助理 · {entry.counts.needs_you ?? 0} 项待处理</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
          </Pressable>
        ))}
        {rooms.map((room) => (
          <Pressable key={room.roomId} onPress={() => { useMobileBotCollaboration.getState().setActiveRoomId(room.roomId); onDismiss(); }} style={[styles.sheetCard, { backgroundColor: activeRoomId === room.roomId ? p.accentContainer : p.surface2, borderColor: activeRoomId === room.roomId ? p.primary : p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{room.name}</Text>
              <Text style={{ fontSize: 12, color: p.muted }}>多助理房间 · {room.memberBotIds.length} 人 · {REPLY_MODES.find((m) => m.value === room.replyMode)?.label}</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
          </Pressable>
        ))}
        {createRoomMode ? (
          <View style={[styles.createBox, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>新建多助理房间</Text>
            <TextInput value={roomName} onChangeText={setRoomName} placeholder="房间名称，例如：发版评审室" placeholderTextColor={p.faint} style={[styles.input, { backgroundColor: p.surface, borderColor: p.divider, color: p.ink }]} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {REPLY_MODES.map((m) => (
                <Pressable key={m.value} onPress={() => setRoomReplyMode(m.value)} style={[styles.modeChip, { backgroundColor: roomReplyMode === m.value ? p.primary : p.surface, borderColor: roomReplyMode === m.value ? p.primary : p.divider }]}>
                  <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: roomReplyMode === m.value ? p.onPrimary : p.ink }}>{m.label}</Text>
                </Pressable>
              ))}
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable onPress={() => setCreateRoomMode(false)} style={{ paddingHorizontal: 12, paddingVertical: 8 }}><Text style={{ color: p.muted, fontSize: 13 }}>取消</Text></Pressable>
              <Pressable disabled={creatingRoom} onPress={() => void handleCreateRoom()} style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: p.primary }}>
                {creatingRoom ? <ActivityIndicator size="small" color={p.onPrimary} /> : <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 13 }}>创建</Text>}
              </Pressable>
            </View>
          </View>
        ) : (
          <Pressable onPress={() => setCreateRoomMode(true)} style={[styles.addRoomBtn, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
            <MaterialCommunityIcons name="plus" size={16} color={p.accentText} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.accentText }}>新建多助理协作房间</Text>
          </Pressable>
        )}
      </View>
    </ExpSheet>
  );
});

const ExperimentalNeedsYouSheet = memo(function ExperimentalNeedsYouSheet({
  palette: p,
  onDismiss,
  onError,
}: {
  palette: Palette;
  onDismiss: () => void;
  onError: (msg: string) => void;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const items = useAssistant((s) => s.items);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);

  const needsYouItems = useMemo<NeedsYouItem[]>(() => {
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems: items, projectOverview });
    return remoteNeedsYou && !remoteNeedsYou.fromFallback
      ? remoteNeedsYou.items.filter(row => row.source !== "schedule" || pendingSchedule(row, items)) : local.items;
  }, [agentsByHost, devices, items, projectOverview, remoteNeedsYou]);

  return (
    <ExpSheet visible onDismiss={onDismiss} title={`需要你 (${needsYouItems.length})`} sub="等待输入、待审批、助理请示、协作交接与定时提醒">
      <View style={{ gap: space.sm }}>
        {needsYouItems.length === 0 ? (
          <Text style={{ textAlign: "center", color: p.muted, fontSize: 13.5, paddingVertical: space.lg }}>当前没有阻塞项，助理运行平稳。</Text>
        ) : needsYouItems.map((item) => {
          const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
          const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
          return (
            <View key={item.id} style={[styles.createBox, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: item.urgency === "now" ? p.accentContainer : p.surface }}>
                  <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
                </View>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{sessionPreview(item.title)}</Text>
              </View>
              <Text numberOfLines={2} style={{ fontSize: 12, color: p.muted }}>{sessionPreview(item.summary || item.subtitle)}</Text>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>{relTime(item.createdAt || item.ts)}</Text>
                {item.source === "approval" && item.actionId ? (
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Pressable onPress={() => void decideAction(item.actionId!, "cancel").catch((e) => onError((e as Error).message))} style={[styles.miniBtn, { backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }]}>
                      <Text style={{ fontSize: 12, color: p.muted }}>取消</Text>
                    </Pressable>
                    <Pressable onPress={() => void decideAction(item.actionId!, "confirm").catch((e) => onError((e as Error).message))} style={[styles.miniBtn, { backgroundColor: p.primary }]}>
                      <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>允许</Text>
                    </Pressable>
                  </View>
                ) : item.source === "schedule" ? (
                  <Pressable accessibilityRole="button" onPress={() => void reviewSchedule(item, onError)} style={[styles.miniBtn, { backgroundColor: p.accentContainer }]}>
                    <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.accentText }}>已查看</Text>
                  </Pressable>
                ) : item.agentKey ? (
                  <Pressable onPress={() => { onDismiss(); openAgentGuarded(router, { key: item.agentKey!, tab: "chat" }); }} style={[styles.miniBtn, { backgroundColor: p.primary }]}>
                    <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>{actionLabel}</Text>
                  </Pressable>
                ) : (
                  <Pressable onPress={() => { onDismiss(); if (item.source === "bot_decision" || item.source === "handoff") router.navigate("/(tabs)/agents"); }} style={[styles.miniBtn, { backgroundColor: p.accentContainer }]}>
                    <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.accentText }}>{actionLabel}</Text>
                  </Pressable>
                )}
              </View>
            </View>
          );
        })}
      </View>
    </ExpSheet>
  );
});

const ExperimentalWorkspaceSheet = memo(function ExperimentalWorkspaceSheet({
  palette: p,
  workspaceTab,
  onSelectTab,
  onOpenAgent,
  onDismiss,
}: {
  palette: Palette;
  workspaceTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  onOpenAgent: (agent: Agent, tab?: "chat" | "files") => void;
  onDismiss: () => void;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);

  const allLiveAgents = useMemo(() => allAgents(agentsByHost).filter((a) => !a.isShell), [agentsByHost]);
  const onlineHosts = useMemo<Device[]>(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const workingAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "working"), [allLiveAgents, devices]);
  const blockedAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "blocked"), [allLiveAgents, devices]);

  return (
    <ExpSheet visible onDismiss={onDismiss} title="实时工作空间" sub={`${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个会话运行中`}>
      <View style={{ gap: space.md }}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {WS_TABS.map((t) => (
            <Pressable key={t.id} onPress={() => onSelectTab(t.id)} style={{ flex: 1, paddingVertical: 7, borderRadius: radius.pill, alignItems: "center", backgroundColor: workspaceTab === t.id ? p.primary : p.surface2 }}>
              <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: workspaceTab === t.id ? p.onPrimary : p.muted }}>{t.label}</Text>
            </Pressable>
          ))}
        </View>
        {workspaceTab === "sessions" ? (
          [...blockedAgents, ...workingAgents].length > 0 ? [...blockedAgents, ...workingAgents].map((a) => (
            <Pressable key={a.key} onPress={() => onOpenAgent(a, "chat")} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{agentTitle(a)}</Text>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{[devices[a.deviceId]?.name, agentSpace(a)].filter(Boolean).join(" · ")}</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
            </Pressable>
          )) : <Text style={{ color: p.muted, fontSize: 13, textAlign: "center", paddingVertical: space.md }}>当前没有正在执行的会话</Text>
        ) : workspaceTab === "files" ? allLiveAgents.slice(0, 6).map((a) => (
          <Pressable key={a.key} onPress={() => onOpenAgent(a, "files")} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{agentTitle(a)}</Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{a.cwd || "工作区文件"}</Text>
            </View>
            <MaterialCommunityIcons name="folder-outline" size={17} color={p.accentText} />
          </Pressable>
        )) : (
          <View style={{ gap: 8 }}>
            {onlineHosts.map((h) => (
              <Pressable key={h.id} onPress={() => { onDismiss(); router.navigate({ pathname: "/(tabs)/agents", params: { host: h.id } }); }} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{h.name}</Text>
                  <Text style={{ fontSize: 11.5, color: p.muted }}>{workspaceTab === "browser" ? "查看该主机内置浏览器与会话" : "打开该主机远程桌面"}</Text>
                </View>
                <MaterialCommunityIcons name={workspaceTab === "browser" ? "web" : "monitor"} size={18} color={p.accentText} />
              </Pressable>
            ))}
            <Pressable onPress={() => { onDismiss(); router.push("/assistant-config/models" as Href); }} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.accentText }}>管理助理模型与服务商</Text>
            </Pressable>
          </View>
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

export function ExperimentalAssistantHub({
  palette: p, assistantName, online, busy, busyLabel, coveredByCall = false,
  renderCompanion, heroScroll, renderChatBody, renderComposer, renderKeyboardAvoiding, renderMarkdown, onOpenPicker, onError, onSendFollowUp,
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
  onError: (msg: string) => void;
  onSendFollowUp: (text: string) => Promise<boolean>;
}) {
  const insets = useSafeAreaInsets();
  const { height: winHeight } = useWindowDimensions();
  const focused = useIsFocused();
  const textScale = useSettings((s) => s.textScale);
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const liveSummarySig = useLive((s) => selectExperimentalAssistantLiveSummarySig(s.agents, s.devices));
  const actionSummarySig = useAssistant((s) => selectExperimentalAssistantActionSig(s.items));
  const projectNeedsYouCount = useMobileProjectBots((s) => countProjectBotNeedsYou(s.overview));
  const remoteNeedsYouCount = useMobileBotCollaboration((s) => (s.needsYou && !s.needsYou.fromFallback ? s.needsYou.items.length : null));
  const activeRoom = useMobileBotCollaboration((s) => (s.activeRoomId ? s.rooms.find((r) => r.roomId === s.activeRoomId) ?? null : null));

  const [teamSheetOpen, setTeamSheetOpen] = useState(false);
  const [needsSheetOpen, setNeedsSheetOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("sessions");
  const [followUpQueue, setFollowUpQueue] = useState<Array<{ id: string; text: string }>>([]);

  useEffect(() => {
    if (!focused) return;
    void loadMobileNeedsYou();
    void loadMobileBotRooms();
    void loadMobileProjectBotOverview();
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
        <View style={styles.headerRow}>
          <View style={styles.headerSide}>
            <Pressable
              testID="experimental-team-btn" accessibilityRole="button" accessibilityLabel="团队与对话"
              onPress={() => setTeamSheetOpen(true)}
              style={({ pressed }) => [styles.slotBtn, pressed && { backgroundColor: p.surface3 }]}
            >
              <MaterialCommunityIcons name={activeRoom ? "account-group" : "account-group-outline"} size={21} color={activeRoom ? p.accentText : p.ink} />
            </Pressable>
            <Pressable
              testID="experimental-workspace-pill" accessibilityRole="button" accessibilityLabel={workspace}
              onPress={() => setWorkspaceOpen(true)}
              style={({ pressed }) => [styles.slotBtn, pressed && { backgroundColor: p.surface3 }]}
            >
              <MaterialCommunityIcons name="monitor" size={21} color={p.ink} />
              {liveSummary.onlineHostsCount > 0 ? <View style={[styles.bellDot, { backgroundColor: p.mint, borderColor: p.page }]} /> : null}
            </Pressable>
          </View>
          <View style={styles.centerCluster}>
            {activeRoom ? (
              <Pressable
                accessibilityRole="button" accessibilityLabel={`${activeRoom.name}，切换房间`}
                onPress={() => setTeamSheetOpen(true)}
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
                active={focused && !coveredByCall && !teamSheetOpen && !needsSheetOpen && !workspaceOpen}
              />
            )}
          </View>
          <View style={styles.headerSide}>
            <Pressable
              testID="experimental-needs-bell-btn" accessibilityRole="button"
              accessibilityLabel={`需要你，${needsYouCount} 项待处理，${statusLine}`}
              onPress={() => setNeedsSheetOpen(true)}
              style={({ pressed }) => [styles.slotBtn, pressed && { backgroundColor: p.surface3 }]}
            >
              <MaterialCommunityIcons name="bell-outline" size={21} color={p.ink} />
              {needsYouCount > 0 ? <View testID="experimental-needs-bell-dot" style={[styles.bellDot, { backgroundColor: p.primary, borderColor: p.page }]} /> : null}
            </Pressable>
            <Pressable
              testID="experimental-assistant-settings" accessibilityRole="button" accessibilityLabel="设置"
              onPress={() => router.navigate("/(tabs)/settings")}
              style={({ pressed }) => [styles.slotBtn, pressed && { backgroundColor: p.surface3 }]}
            >
              <MaterialCommunityIcons name="cog-outline" size={21} color={p.ink} />
            </Pressable>
          </View>
        </View>
        {!activeRoom && !keyboardOpen && (actionSummary.firstPendingSummary || liveSummary.firstBlockedTitle) ? (
          <Text numberOfLines={1} style={{ fontSize: 11, textAlign: "center", color: p.muted, marginTop: space.xs }}>{statusLine}</Text>
        ) : null}
      </View>

      {activeRoom ? (
        <ExperimentalActiveRoomView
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

      {teamSheetOpen ? (
        <ExperimentalTeamSheet
          palette={p}
          assistantName={assistantName}
          activeRoomId={activeRoom?.roomId ?? null}
          onDismiss={dismissTeamSheet}
          onError={onError}
        />
      ) : null}

      {needsSheetOpen ? (
        <ExperimentalNeedsYouSheet
          palette={p}
          onDismiss={dismissNeedsSheet}
          onError={onError}
        />
      ) : null}

      {workspaceOpen ? (
        <ExperimentalWorkspaceSheet
          palette={p}
          workspaceTab={workspaceTab}
          onSelectTab={setWorkspaceTab}
          onOpenAgent={openAgentRoute}
          onDismiss={dismissWorkspaceSheet}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fallbackSheet: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0, justifyContent: "flex-end", zIndex: 40 },
  fallbackSheetCard: { maxHeight: "76%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.lg },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", height: HERO_LAYOUT_HEIGHT_DP },
  heroFrame: { width: HERO_LAYOUT_HEIGHT_DP, height: HERO_LAYOUT_HEIGHT_DP, alignItems: "center", justifyContent: "center" },
  headerSide: { width: 88, flexDirection: "row", alignItems: "center" },
  slotBtn: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  centerCluster: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center" },
  roomTitle: { minHeight: 44, maxWidth: "100%", alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
  bellDot: { position: "absolute", right: 7, top: 7, width: 8.5, height: 8.5, borderRadius: 4.5, borderWidth: 1.5 },
  roomBanner: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  roomUserBubble: { alignSelf: "flex-end", maxWidth: "78%", borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 9 },
  roomFramelessReply: { alignSelf: "stretch", paddingHorizontal: 2, gap: 4 },
  roomComposer: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.xl, borderWidth: 1 },
  sendCircle: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  queueItem: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
  sheetCard: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 12, borderRadius: radius.md, borderWidth: 1 },
  createBox: { padding: 12, borderRadius: radius.md, borderWidth: 1, gap: 8 },
  input: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: radius.sm, borderWidth: 1 },
  modeChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, borderWidth: 1 },
  addRoomBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 11, borderRadius: radius.pill, borderWidth: 1 },
  miniBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill },
});
