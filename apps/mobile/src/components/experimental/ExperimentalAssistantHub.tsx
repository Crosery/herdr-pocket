/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub (Tab 2 `助理`).
 * - 3-part symmetrical header (40x40 Left `团队与对话` | Center Orb + Name + 1-line prioritized live status | 40x40 Right `需要你` Bell).
 * - Compact `工作空间` live pill below header opening tabbed Workspace sheet (`活跃会话 · 浏览器 · 桌面 · 文件`).
 * - Zero detached project-manager banner inside chat stream; supports Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useIsFocused, type Href } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import { decideAction, useAssistant } from "../../lib/assistant";
import { agentSpace, agentTitle, relTime } from "../../lib/format";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import {
  selectFirstBlockedAgentTitle,
  selectFirstPendingActionSummary,
  selectOnlineBlockedAgentsCount,
  selectOnlineHostsCount,
  selectPendingAssistantActionsCount,
  selectProjectBotNeedsYouCount,
  selectWorkingAgentsCount,
} from "../../lib/mobileRenderStability";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  buildLocalNeedsYouFallback,
  createMobileBotRoom,
  deleteMobileBotRoom,
  isMobileBotRoomStopped,
  loadMobileBotRoomMessages,
  loadMobileBotRooms,
  loadMobileNeedsYou,
  resolveMobileBotRoomSenderName,
  sendMobileBotRoomMessage,
  startMobileBotRoomMessageSync,
  stopMobileBotRoom,
  useMobileBotCollaboration,
  type BotRoomMessage,
  type BotRoomRecord,
  type BotRoomReplyMode,
  type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { allAgents, useLive } from "../../lib/store";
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

const EMPTY_ROOM_MESSAGES: readonly BotRoomMessage[] = [];
const EMPTY_PROJECT_ENTRIES: NonNullable<ProjectBotOverviewSnapshot["projects"]> = [];

const selectPendingActionSummaryFromStore = (s: { items: readonly AssistantItem[] }) =>
  selectFirstPendingActionSummary(s.items);
const selectPendingActionsCountFromStore = (s: { items: readonly AssistantItem[] }) =>
  selectPendingAssistantActionsCount(s.items);
const selectBlockedAgentsCountFromStore = (s: { agents: Record<string, Agent[]>; devices: Record<string, Device> }) =>
  selectOnlineBlockedAgentsCount(s.agents, s.devices);
const selectWorkingAgentsCountFromStore = (s: { agents: Record<string, Agent[]>; devices: Record<string, Device> }) =>
  selectWorkingAgentsCount(s.agents, s.devices);
const selectOnlineHostsCountFromStore = (s: { devices: Record<string, Device> }) =>
  selectOnlineHostsCount(s.devices);
const selectFirstBlockedTitleFromStore = (s: { agents: Record<string, Agent[]>; devices: Record<string, Device> }) =>
  selectFirstBlockedAgentTitle(s.agents, s.devices, agentTitle);
const selectProjectNeedsYouCountFromStore = (s: { overview: ProjectBotOverviewSnapshot | null }) =>
  selectProjectBotNeedsYouCount(s.overview);
const selectProjectEntriesFromStore = (s: { overview: ProjectBotOverviewSnapshot | null }) =>
  s.overview?.projects ?? EMPTY_PROJECT_ENTRIES;
const selectEmptyProjectEntries = () => EMPTY_PROJECT_ENTRIES;
const selectRemoteNeedsYouCount = (s: { needsYou: { fromFallback: boolean; items: readonly NeedsYouItem[] } | null }) =>
  s.needsYou && !s.needsYou.fromFallback ? s.needsYou.items.length : null;
const selectActiveRoom = (s: { activeRoomId: string | null; rooms: readonly BotRoomRecord[] }) =>
  s.activeRoomId ? s.rooms.find((r) => r.roomId === s.activeRoomId) ?? null : null;
const selectActiveRoomMessages = (s: { activeRoomId: string | null; messagesByRoom: Record<string, BotRoomMessage[]> }) =>
  s.activeRoomId ? s.messagesByRoom[s.activeRoomId] ?? EMPTY_ROOM_MESSAGES : EMPTY_ROOM_MESSAGES;
const selectSendingActiveRoom = (s: { activeRoomId: string | null; sendingRoomId: string | null }) =>
  Boolean(s.activeRoomId && s.sendingRoomId === s.activeRoomId);

/** Sheet-isolated Team & Rooms switcher: subscribes to full rooms/overview ONLY while open. */
function ExperimentalTeamSheet({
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
}

/** Sheet-isolated Needs-You drawer: subscribes to full agents/items ONLY while open. */
function ExperimentalNeedsYouSheet({
  palette: p,
  onDismiss,
  onError,
}: {
  palette: Palette;
  onDismiss: () => void;
  onError: (msg: string) => void;
}) {
  const items = useAssistant((s) => s.items);
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);

  const needsYouItems = useMemo<NeedsYouItem[]>(() => {
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems: items, projectOverview });
    return remoteNeedsYou && !remoteNeedsYou.fromFallback ? remoteNeedsYou.items : local.items;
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
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{item.title}</Text>
              </View>
              <Text numberOfLines={2} style={{ fontSize: 12, color: p.muted }}>{item.summary || item.subtitle}</Text>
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
}

/** Sheet-isolated Workspace drawer: subscribes to full agents/devices ONLY while open. */
function ExperimentalWorkspaceSheet({
  palette: p,
  onDismiss,
  onOpenAgent,
}: {
  palette: Palette;
  onDismiss: () => void;
  onOpenAgent: (agent: Agent, tab?: "chat" | "files") => void;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("sessions");

  const allLiveAgents = useMemo(() => allAgents(agentsByHost).filter((a) => !a.isShell), [agentsByHost]);
  const onlineHosts = useMemo<Device[]>(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const workingAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "working"), [allLiveAgents, devices]);
  const blockedAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "blocked"), [allLiveAgents, devices]);

  return (
    <ExpSheet visible onDismiss={onDismiss} title="实时工作空间" sub={`${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个会话运行中`}>
      <View style={{ gap: space.md }}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {WS_TABS.map((t) => (
            <Pressable key={t.id} onPress={() => setWorkspaceTab(t.id)} style={{ flex: 1, paddingVertical: 7, borderRadius: radius.pill, alignItems: "center", backgroundColor: workspaceTab === t.id ? p.primary : p.surface2 }}>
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
}

export const ExperimentalAssistantHub = memo(function ExperimentalAssistantHub({
  palette: p, assistantName, online, busy, busyLabel,
  renderCompanion, renderChatBody, renderComposer, onOpenPicker, onError, onSendFollowUp,
}: {
  palette: Palette;
  assistantName: string;
  online: boolean;
  busy: boolean;
  busyLabel: string | null;
  renderCompanion: () => ReactNode;
  renderChatBody: () => ReactNode;
  renderComposer: () => ReactNode;
  onOpenPicker: () => void;
  onError: (msg: string) => void;
  onSendFollowUp: (text: string) => Promise<boolean>;
}) {
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const pendingActionSummary = useAssistant(selectPendingActionSummaryFromStore);
  const pendingActionsCount = useAssistant(selectPendingActionsCountFromStore);
  const blockedAgentsCount = useLive(selectBlockedAgentsCountFromStore);
  const workingAgentsCount = useLive(selectWorkingAgentsCountFromStore);
  const onlineHostsCount = useLive(selectOnlineHostsCountFromStore);
  const blockedTitle = useLive(selectFirstBlockedTitleFromStore);
  const projectNeedsYouCount = useMobileProjectBots(selectProjectNeedsYouCountFromStore);
  const remoteNeedsYouCount = useMobileBotCollaboration(selectRemoteNeedsYouCount);
  const activeRoom = useMobileBotCollaboration(selectActiveRoom);
  const activeRoomMessages = useMobileBotCollaboration(selectActiveRoomMessages);
  const sendingActiveRoom = useMobileBotCollaboration(selectSendingActiveRoom);
  const roomProjectEntries = useMobileProjectBots(activeRoom ? selectProjectEntriesFromStore : selectEmptyProjectEntries);

  const [teamSheetOpen, setTeamSheetOpen] = useState(false);
  const [needsSheetOpen, setNeedsSheetOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [roomDraft, setRoomDraft] = useState("");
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

  const needsYouCount = remoteNeedsYouCount ?? (blockedAgentsCount + pendingActionsCount + projectNeedsYouCount);

  const statusLine = useMemo(() => resolveExperimentalAssistantStatusLine({
    pendingActionSummary,
    blockedTitle,
    busy, busyLabel, workingCount: workingAgentsCount, online,
  }), [blockedTitle, busy, busyLabel, online, pendingActionSummary, workingAgentsCount]);

  const roomBots = useMemo(() => roomProjectEntries.map((e) => e.bot), [roomProjectEntries]);
  const activeRoomStopped = useMemo(() => isMobileBotRoomStopped(activeRoom), [activeRoom]);

  useEffect(() => {
    if (focused && activeRoom?.roomId) void loadMobileBotRoomMessages(activeRoom.roomId);
  }, [focused, activeRoom?.roomId]);

  useEffect(() => {
    if (!focused || !activeRoom?.roomId || activeRoomStopped || (!activeRoom.busy && !sendingActiveRoom)) return undefined;
    return startMobileBotRoomMessageSync(activeRoom.roomId);
  }, [focused, activeRoom?.roomId, activeRoom?.busy, activeRoom?.sequence, activeRoomStopped, sendingActiveRoom]);
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const v3Bar = computeV3TabBarMetrics(insets.bottom);

  const roomDraftVersionRef = useRef(0);
  const activeRoomIdRef = useRef<string | null>(activeRoom?.roomId ?? null);
  if (activeRoomIdRef.current !== (activeRoom?.roomId ?? null)) {
    activeRoomIdRef.current = activeRoom?.roomId ?? null;
    roomDraftVersionRef.current += 1;
  }

  const handleRoomDraftChange = (next: string) => {
    roomDraftVersionRef.current += 1;
    setRoomDraft(next);
  };

  const handleSendRoom = async () => {
    if (!activeRoom || !roomDraft.trim()) return;
    const targetRoomId = activeRoom.roomId;
    const text = roomDraft.trim();
    const sendVersion = ++roomDraftVersionRef.current;
    setRoomDraft("");
    try {
      await sendMobileBotRoomMessage(targetRoomId, text);
    } catch (err) {
      if (activeRoomIdRef.current === targetRoomId && roomDraftVersionRef.current === sendVersion) {
        roomDraftVersionRef.current += 1;
        setRoomDraft(text);
      }
      onError((err as Error).message || "发送失败");
    }
  };

  const openAgentRoute = useCallback((agent: Agent, tab: "chat" | "files" = "chat") => {
    setWorkspaceOpen(false);
    setNeedsSheetOpen(false);
    openAgentGuarded(router, { key: agent.key, tab });
  }, []);
  const closeTeamSheet = useCallback(() => setTeamSheetOpen(false), []);
  const closeNeedsSheet = useCallback(() => setNeedsSheetOpen(false), []);
  const closeWorkspace = useCallback(() => setWorkspaceOpen(false), []);

  return (
    <View testID="experimental-assistant-hub" style={{ flex: 1, backgroundColor: p.page }}>
      <View style={[styles.headerWrap, { paddingTop: insets.top + space.sm, paddingLeft: padLeft, paddingRight: padRight, backgroundColor: p.pageTop, borderBottomColor: p.divider }]}>
        <View style={styles.headerRow}>
          <Pressable testID="experimental-team-btn" accessibilityRole="button" accessibilityLabel="团队与对话" onPress={() => setTeamSheetOpen(true)} style={({ pressed }) => [styles.slotBtn, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: activeRoom ? p.primary : p.divider }]}>
            <MaterialCommunityIcons name={activeRoom ? "account-group" : "account-group-outline"} size={20} color={activeRoom ? p.accentText : p.ink} />
          </Pressable>

          <Pressable accessibilityRole="button" accessibilityLabel={`${activeRoom ? activeRoom.name : assistantName}，${statusLine}`} onPress={activeRoom ? () => setTeamSheetOpen(true) : onOpenPicker} style={styles.centerSlot}>
            {renderCompanion()}
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, color: p.ink }}>{activeRoom ? activeRoom.name : assistantName}</Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: needsYouCount > 0 ? p.accentText : p.muted }}>
                {activeRoom ? `${activeRoom.memberBotIds.length} 位助理 · ${REPLY_MODES.find((m) => m.value === activeRoom.replyMode)?.label ?? "主理人回复"}` : statusLine}
              </Text>
            </View>
          </Pressable>

          <Pressable testID="experimental-needs-bell-btn" accessibilityRole="button" accessibilityLabel={`需要你，${needsYouCount} 项待处理`} onPress={() => setNeedsSheetOpen(true)} style={({ pressed }) => [styles.slotBtn, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: needsYouCount > 0 ? p.accentBorder : p.divider }]}>
            <MaterialCommunityIcons name="bell-outline" size={20} color={needsYouCount > 0 ? p.accentText : p.ink} />
            {needsYouCount > 0 ? <View testID="experimental-needs-bell-dot" style={[styles.bellDot, { backgroundColor: p.primary, borderColor: p.surface }]} /> : null}
          </Pressable>
        </View>

        <Pressable testID="experimental-workspace-pill" accessibilityRole="button" accessibilityLabel={`工作空间：${onlineHostsCount} 台电脑在线，${workingAgentsCount} 个运行中`} onPress={() => setWorkspaceOpen(true)} style={({ pressed }) => [styles.wsPill, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: p.divider }]}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: onlineHostsCount > 0 ? p.primary : p.faint }} />
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
            工作空间 · {onlineHostsCount} 台电脑在线 · {workingAgentsCount} 个运行中
          </Text>
          <MaterialCommunityIcons name="chevron-down" size={14} color={p.faint} />
        </Pressable>
      </View>

      {activeRoom ? (
        <View style={{ flex: 1 }}>
          <View style={[styles.roomBanner, { paddingHorizontal: padLeft, backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
            <Pressable onPress={() => useMobileBotCollaboration.getState().setActiveRoomId(null)} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <MaterialCommunityIcons name="arrow-left" size={16} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>返回 {assistantName} 主对话</Text>
            </Pressable>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              {activeRoomStopped ? (
                <Text testID="experimental-room-stopped-badge" style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.warn }}>
                  已停止{activeRoom.stoppedThroughSequence ? ` #${activeRoom.stoppedThroughSequence}` : ""}
                </Text>
              ) : (
                <Pressable accessibilityRole="button" accessibilityLabel="停止房间回复" onPress={() => void stopMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message))}>
                  <Text style={{ fontSize: 12, color: p.muted }}>停止</Text>
                </Pressable>
              )}
              <Pressable onPress={() => void deleteMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message))}>
                <Text style={{ fontSize: 12, color: p.error }}>删除房间</Text>
              </Pressable>
            </View>
          </View>
          <ScrollView contentContainerStyle={{ padding: padLeft, gap: space.sm, paddingBottom: v3Bar.scrollBottomPadding }}>
            {activeRoom.hasMoreMessages && activeRoom.nextBeforeSequence ? (
              <Pressable onPress={() => void loadMobileBotRoomMessages(activeRoom.roomId, { beforeSequence: activeRoom.nextBeforeSequence })} style={{ alignSelf: "center", paddingHorizontal: 12, paddingVertical: 5 }}>
                <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>加载更早消息</Text>
              </Pressable>
            ) : null}
            {activeRoomMessages.length === 0 ? (
              <Text style={{ textAlign: "center", color: p.muted, fontSize: 13, paddingVertical: space.xl }}>
                房间助理将按「{REPLY_MODES.find((m) => m.value === activeRoom.replyMode)?.label}」协作回复。
              </Text>
            ) : activeRoomMessages.map((m) => {
              const senderLabel = resolveMobileBotRoomSenderName(m, roomBots);
              const isStopBoundary = Boolean(activeRoom.stoppedThroughSequence && m.sequence && m.sequence === activeRoom.stoppedThroughSequence);
              return (
                <View key={m.messageId || m.id} style={[styles.roomBubble, { alignSelf: m.role === "user" ? "flex-end" : "flex-start", backgroundColor: m.role === "user" ? p.accentContainer : p.surface, borderColor: p.divider }]}>
                  {m.role !== "user" ? (
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: m.role === "system" ? p.muted : p.accentText }}>{senderLabel}</Text>
                  ) : null}
                  <Text style={{ color: p.ink, fontSize: 14.5, lineHeight: 20 }}>{m.text}</Text>
                  {isStopBoundary ? <Text style={{ fontSize: 10.5, color: p.warn }}>已停于此</Text> : null}
                </View>
              );
            })}
          </ScrollView>
          <View style={[styles.roomComposer, { marginHorizontal: padLeft, marginBottom: v3Bar.composerBottomMargin, backgroundColor: p.surface, borderColor: p.divider }]}>
            <TextInput testID="experimental-room-input" value={roomDraft} onChangeText={handleRoomDraftChange} placeholder={`在「${activeRoom.name}」发消息…`} placeholderTextColor={p.faint} style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 14.5, paddingVertical: 6 }} />
            {sendingActiveRoom ? (
              <Pressable testID="experimental-room-composer-stop-btn" accessibilityRole="button" accessibilityLabel="停止房间回复" onPress={() => void stopMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message || "停止失败"))} style={[styles.sendCircle, { backgroundColor: p.errorContainer }]}>
                <MaterialCommunityIcons name="stop" size={16} color={p.error} />
              </Pressable>
            ) : (
              <Pressable testID="experimental-room-send-btn" accessibilityRole="button" accessibilityLabel="发送到协作房间" disabled={!roomDraft.trim()} onPress={() => void handleSendRoom()} style={[styles.sendCircle, { backgroundColor: roomDraft.trim() ? p.primary : p.surface3 }]}>
                <MaterialCommunityIcons name="arrow-up" size={18} color={roomDraft.trim() ? p.onPrimary : p.faint} />
              </Pressable>
            )}
          </View>
        </View>
      ) : (
        <View style={{ flex: 1 }}>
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
        </View>
      )}

      {teamSheetOpen ? (
        <ExperimentalTeamSheet palette={p} assistantName={assistantName} activeRoomId={activeRoom?.roomId ?? null} onDismiss={closeTeamSheet} onError={onError} />
      ) : null}
      {needsSheetOpen ? (
        <ExperimentalNeedsYouSheet palette={p} onDismiss={closeNeedsSheet} onError={onError} />
      ) : null}
      {workspaceOpen ? (
        <ExperimentalWorkspaceSheet palette={p} onDismiss={closeWorkspace} onOpenAgent={openAgentRoute} />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  fallbackSheet: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0, justifyContent: "flex-end", zIndex: 40 },
  fallbackSheetCard: { maxHeight: "76%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.lg },
  headerWrap: { paddingBottom: space.xs, borderBottomWidth: StyleSheet.hairlineWidth, gap: 8 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 46 },
  slotBtn: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  centerSlot: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 8 },
  bellDot: { position: "absolute", right: 7, top: 7, width: 9, height: 9, borderRadius: 5, borderWidth: 1.5 },
  wsPill: { alignSelf: "center", height: 30, paddingHorizontal: 12, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6, borderWidth: StyleSheet.hairlineWidth },
  roomBanner: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  roomBubble: { maxWidth: "85%", borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 8, gap: 2 },
  roomComposer: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.xl, borderWidth: 1 },
  sendCircle: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
  queueItem: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
  sheetCard: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 12, borderRadius: radius.md, borderWidth: 1 },
  createBox: { padding: 12, borderRadius: radius.md, borderWidth: 1, gap: 8 },
  input: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: radius.sm, borderWidth: 1 },
  modeChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, borderWidth: 1 },
  addRoomBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 11, borderRadius: radius.pill, borderWidth: 1 },
  miniBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill },
});
