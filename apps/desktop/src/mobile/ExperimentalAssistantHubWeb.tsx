/**
 * Calm Single-Column Assistant & Multi-Bot Hub for H5 / HarmonyOS.
 * Centered identity editing; team, live workspace and attention use independent actions.
 * Delegates Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`) & 5-source `需要你` to `botCollaborationClient`.
 */
import { hasPromptEvidence, promptStatus } from "../lib/agentPromptEvidence";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bell, BookOpen, ChevronRight, Folder, Monitor, Plus, Trash2, Users } from "lucide-react";
import { appendBotRoomMention, type BotRoomReplyMode, type Device } from "@herdr-pocket/protocol";
import { AssistantPhoneMemoTab } from "../components/AssistantPhoneMemoTab";
import { BotChatBusyIndicator, BotChatComposer, BotChatLiveReplyRow, BotChatMessageRow } from "../components/BotChatSurface";
import { BotAvatarImg } from "../components/BotTeamRosterSection";
import { CollabBotDeleteModal } from "../components/CollabBotDeleteModal";
import { PhoneAssistantHeroWeb } from "../components/mobile/PhoneAssistantHeroWeb";
import {
  createH5RoomHandoffController,
  type AssistantHandoffPhase,
  type H5RoomHandoffController,
} from "../lib/assistantHandoffMotion";
import { useAssistantQuickRailModel } from "../lib/assistantQuickRail";
import "../styles/assistant-quick-rail.css";
import "../styles/assistant-handoff-motion.css";
import "../styles/mobile-phone.css";
import { PocketBadge, PocketButton, PocketCheckbox, PocketIconButton, PocketInput, PocketModal, PocketSelect, useToast } from "../components/PocketUI";
import { assistantStore, decideAssistantAction } from "../lib/assistant";
import { botSideSurfaceStore, dispatchBotDraft, isBotRoomRemoving, setBotSideDraft, useBotDraftDelivery, useBotRoomRemoving } from "../lib/botLifecycle";
import {
  EMPTY_BOT_ROOM_LIVE_REPLIES,
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  botCollaborationStore,
  botRoomLiveStore,
  buildLocalNeedsYouFallback,
  createBotRoom,
  deleteBotRoom,
  isBotRoomStopped,
  loadBotRoomMessages,
  loadBotRooms,
  loadNeedsYouSnapshot,
  openDirectBotRoom,
  sendBotRoomMessage,
  setWebActiveBotRoomId,
  startBotRoomMessageSync,
  stopBotRoom,
  subscribeOpenBotRoom,
  type BotRoomRecord,
  type NeedsYouItem,
} from "../lib/botCollaborationClient";
import { isMockServer } from "../lib/mock";
import { openPortalSurface } from "../lib/portalClient";
import { loadProjectBotOverview, openProjectBotDrawer, projectBotStore, type ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { agentSpace, agentTitle, allAgents, liveStore, relTime, settingsStore } from "../lib/store";
import { listGroup } from "../shell/agentInfo";
import { AssistantView } from "../views/AssistantView";
import { MobileQuotaQuickSwitchSheetWeb, MobileQuotaStatusDotWeb } from "./MobileQuotaQuickSwitchWeb";
import { PocketMobileComposerShellWeb } from "./PocketMobileComposerShellWeb";
import { QUICK_EDIT_BUTTON_LABEL, buildQuickEditPrompt, prefillWebAssistantComposer } from "./quickEditPrompt";

export type WebBotRoomReplyMode = "lead" | "all" | "mentions";
export type WebBotRoomRecord = BotRoomRecord;

const REPLY_MODES: ReadonlyArray<{ value: BotRoomReplyMode & WebBotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主理人回复" },
  { value: "mentions", label: "点名回复" },
  { value: "all", label: "全员回复" },
];

function rosterKey(bots: readonly ExtendedProjectBotRecord[]) {
  const { server, deviceId } = settingsStore.get();
  return JSON.stringify([server, deviceId, bots.map(b => [b.projectId, b.createdAt, b.name])]);
}

function WebRoomCreator({ bots, close }: { bots: ExtendedProjectBotRecord[]; close: (room?: BotRoomRecord) => void }) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<WebBotRoomReplyMode>("lead");
  const [members, setMembers] = useState<string[]>([]);
  const [lead, setLead] = useState("");
  const [saving, setSaving] = useState(false);
  const locked = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const toast = useToast();
  const key = rosterKey(bots);
  const current = () => mounted.current && key === rosterKey(projectBotStore.get().overview?.projects.map(e => e.bot) ?? []);
  const label = (b: ExtendedProjectBotRecord) => bots.some(x => x !== b && x.name === b.name) ? b.name + " · " + b.projectId : b.name;
  const options = bots.filter(b => members.includes(b.projectId)).map(b => ({ value: b.projectId, label: label(b) }));
  const valid = name.trim() && members.includes(lead) && options.length === members.length;
  const submit = async () => {
    if (locked.current || !valid || !current()) return;
    locked.current = true;
    setSaving(true);
    try {
      const room = await createBotRoom({ name: name.trim(), memberBotIds: members, leadBotId: lead, replyMode: mode });
      if (current() && botCollaborationStore.get().rooms.some(r => r.roomId === room.roomId)) close(room);
    } catch (err) {
      if (current()) toast((err as Error).message || "创建房间失败", true);
    } finally {
      locked.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  return <div className="stack" style={{ gap: 10 }}>
    <PocketInput disabled={saving} value={name} onChange={e => setName(e.target.value)} placeholder="输入房间名称，例如：发版评审室" />
    <strong>{bots.length ? "选择成员" : "请先创建一位协作助理"}</strong>
    {bots.map(b => <label className="row" style={{ gap: 10, minHeight: 36 }} key={b.projectId}>
      <PocketCheckbox checked={members.includes(b.projectId)} disabled={saving} ariaLabel={"选择成员 " + label(b)}
        onCheckedChange={checked => {
          setMembers(prev => checked ? [...new Set([...prev, b.projectId])] : prev.filter(id => id !== b.projectId));
          if (!checked && b.projectId === lead) setLead("");
        }} />
      <span className="truncate">{label(b)}</span>
    </label>)}
    <span>主理人</span>
    <PocketSelect ariaLabel="主理人" value={lead} options={options} disabled={saving || !options.length}
      placeholder={members.length ? "请选择主理人" : "先选择成员"} onValueChange={setLead} />
    <div className="mp-seg" role="tablist" aria-label="房间回复模式">
      {REPLY_MODES.map(m => <button key={m.value} type="button" role="tab" disabled={saving} aria-selected={mode === m.value}
        className={`mp-seg-btn${mode === m.value ? " active" : ""}`} onClick={() => setMode(m.value)}>{m.label}</button>)}
    </div>
    <small className="faint">所有已选成员均能看到房间消息。{mode === "mentions" ? "每次发送前需点名成员。" : ""}</small>
    <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
      <PocketButton size="sm" disabled={saving} variant="ghost" onClick={() => close()}>取消</PocketButton>
      <PocketButton size="sm" disabled={saving || !valid} variant="primary" onClick={() => void submit()}>创建房间</PocketButton>
    </div>
  </div>;
}

export function resolveWebAssistantStatusLine(input: {
  pendingActionSummary?: string | null;
  blockedTitle?: string | null;
  errorTitle?: string | null;
  busy: boolean;
  busyLabel?: string | null;
  workingCount: number;
  online: boolean;
}): string {
  if (!input.online) return "等待重连…";
  if (input.pendingActionSummary) return `等待确认 · ${input.pendingActionSummary}`;
  if (input.errorTitle) return `出错了 · ${input.errorTitle}`;
  if (input.blockedTitle) return `需要输入 · ${input.blockedTitle}`;
  if (input.busy) return `正在执行 · ${input.busyLabel && input.busyLabel !== "在想" ? input.busyLabel : "处理中"}`;
  if (input.workingCount > 0) return `${input.workingCount} 个会话运行中`;
  return "随时待命";
}

export function ExperimentalAssistantHubWeb({
  onOpenAgent,
  onOpenWorkbench,
  onOpenAdvancedMemories,
  openMemoSignal,
}: {
  onOpenAgent: (agentKey: string, tab?: "chat" | "term") => void;
  onOpenWorkbench?: (agentKey: string) => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  openMemoSignal?: number;
}) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const devices = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const items = assistantStore.use((s) => s.items);
  const busy = assistantStore.use((s) => s.busy);
  const busyLabel = assistantStore.use((s) => s.busyLabel);
  const customName = assistantStore.use((s) => s.settings.customName);
  const projectOverview = projectBotStore.use((s) => s.overview);
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const remoteNeedsYou = botCollaborationStore.use((s) => s.needsYou);
  const activeRoomId = botCollaborationStore.use((s) => s.webActiveRoomId);
  const setActiveRoomId = setWebActiveBotRoomId;

  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteBotTarget, setDeleteBotTarget] = useState<{ id: string; name: string } | null>(null);
  const removing = useBotRoomRemoving(activeRoomId);
  const [teamOpen, setTeamOpen] = useState(false);
  const [heroOpen, setHeroOpen] = useState(false);
  const [needsOpen, setNeedsOpen] = useState(false);
  const [memoOpen, setMemoOpen] = useState(false);
  const [memoEditing, setMemoEditing] = useState(false);
  const lastMemoSignalRef = useRef(openMemoSignal ?? 0);
  useEffect(() => {
    if (openMemoSignal && openMemoSignal !== lastMemoSignalRef.current) {
      lastMemoSignalRef.current = openMemoSignal;
      setMemoOpen(true);
    }
  }, [openMemoSignal]);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"sessions" | "browser" | "desktop" | "files">("sessions");
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [quotasOpen, setQuotasOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const headerSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const stopping = useRef(new Set<string>());

  const prefillInMainChat = (prompt: string) => {
    setNeedsOpen(false);
    h5HandoffRef.current?.commitImmediate(null);
    if (!prefillWebAssistantComposer(rootRef.current, prompt) && typeof window !== "undefined") {
      window.requestAnimationFrame(() => { prefillWebAssistantComposer(rootRef.current, prompt); });
    }
  };

  const assistantName = customName?.trim() || "小羊";
  const online = link === "online" || Boolean(server && isMockServer(server));

  useEffect(() => {
    void loadProjectBotOverview();
    void loadNeedsYouSnapshot();
    void loadBotRooms();
  }, [server, link]);

  const activeRoom = activeRoomId ? rooms.find((r) => r.roomId === activeRoomId) ?? null : null;
  const direct = activeRoom?.kind === "direct";
  const label = (room: BotRoomRecord) => {
    const title = room.kind === "direct" ? room.name + " · " + (room.topicName || "默认对话") : room.name;
    return rooms.filter(r => r.name === room.name && r.topicName === room.topicName).length > 1
      ? title + " · " + room.roomId.slice(-6) : title;
  };
  const roomTitle = activeRoom ? label(activeRoom) : "";
  const draftKey = direct ? `web:${activeRoom.directBotId}:${activeRoom.roomId}` : `room:${activeRoomId}`;
  const roomDraft = botSideSurfaceStore.use(s => s.draftByKey[draftKey] ?? "");
  const delivery = useBotDraftDelivery(draftKey);
  const sendingRoomId = delivery?.status === "pending" ? activeRoomId : null;
  const targetKey = (r: BotRoomRecord) => JSON.stringify([settingsStore.get().server, settingsStore.get().deviceId,
    r.roomId, r.createdAt, r.kind, r.directBotId, r.topicName, r.name, r.leadBotId, r.memberBotIds]);
  const selection = activeRoom ? targetKey(activeRoom) : null;
  const stillSelected = () => {
    const s = botCollaborationStore.get(), live = s.rooms.find(r => r.roomId === s.webActiveRoomId);
    return !!live && targetKey(live) === selection;
  };
  useEffect(() => { setDeleteTarget(null); }, [selection]);
  const activeMessages = activeRoom?.messages ?? [];
  const activeRoomStopped = isBotRoomStopped(activeRoom);
  const activeLiveReplies = botRoomLiveStore.use((s) => (activeRoom?.roomId ? s.byRoom[activeRoom.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES : EMPTY_BOT_ROOM_LIVE_REPLIES));
  const knownBots = useMemo<ExtendedProjectBotRecord[]>(
    () => (projectOverview?.projects ?? []).map((p) => p.bot as ExtendedProjectBotRecord),
    [projectOverview],
  );
  const { items: quickRailItems } = useAssistantQuickRailModel();
  const [h5HandoffPhase, setH5HandoffPhase] = useState<AssistantHandoffPhase>("idle");
  const h5HandoffRef = useRef<H5RoomHandoffController | null>(null);
  useEffect(() => {
    const ctrl = createH5RoomHandoffController({
      getCurrentRoomId: () => {
        const s = botCollaborationStore.get();
        return s.webActiveRoomId && s.rooms.some((r) => r.roomId === s.webActiveRoomId) ? s.webActiveRoomId : null;
      },
      commitRoomId: (roomId) => setActiveRoomId(roomId),
      onPhaseChange: (phase) => setH5HandoffPhase(phase),
    });
    h5HandoffRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (h5HandoffRef.current === ctrl) h5HandoffRef.current = null;
    };
  }, []);
  const openDirectSpecialist = async (botId: string, preferredRoomId?: string) => {
    setTeamOpen(false);
    const existing =
      (preferredRoomId ? rooms.find((r) => r.roomId === preferredRoomId && r.directBotId === botId) : null) ??
      rooms.find((r) => r.kind === "direct" && r.directBotId === botId);
    if (existing) {
      h5HandoffRef.current?.transitionTo(existing.roomId);
      return;
    }
    await h5HandoffRef.current?.transitionAsync(
      async () => (await openDirectBotRoom(botId))?.roomId ?? null,
      () => openProjectBotDrawer(botId),
    );
  };

  useEffect(() => subscribeOpenBotRoom(activeRoom?.roomId), [activeRoom?.roomId]);

  useEffect(() => {
    if (activeRoom?.roomId) void loadBotRoomMessages(activeRoom.roomId);
  }, [activeRoom?.roomId]);

  useEffect(() => {
    if (!activeRoom?.roomId || activeRoomStopped || (!activeRoom.busy && sendingRoomId !== activeRoom.roomId)) return undefined;
    return startBotRoomMessageSync(activeRoom.roomId);
  }, [activeRoom?.roomId, activeRoom?.busy, activeRoom?.sequence, activeRoomStopped, sendingRoomId]);

  const allLive = useMemo(() => allAgents(agentsMap).filter((a) => !a.isShell), [agentsMap]);
  const onlineHosts = useMemo<Device[]>(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const blockedAgents = useMemo(() => allLive.filter((a) => devices[a.deviceId]?.online && promptStatus(a) === "blocked"), [allLive, devices]);
  const workingAgents = useMemo(() => allLive.filter(a => listGroup(a, devices) === "working"), [allLive, devices]);
  const pendingActions = useMemo(() => items.filter((it) => it.action?.state === "pending"), [items]);

  const unifiedNeedsYou = useMemo<NeedsYouItem[]>(() => {
    const base = remoteNeedsYou?.items ?? buildLocalNeedsYouFallback().items;
    const current = new Set(allLive.filter(a => devices[a.deviceId]?.online && (a.errored || hasPromptEvidence(a))).map(a => a.key));
    const map = new Map<string, NeedsYouItem>();
    for (const item of base) {
      if (item.source === "agent_blocked" && (!item.agentKey || !current.has(item.agentKey))) continue;
      map.set(item.id, item);
    }
    for (const it of pendingActions) {
      const aid = it.action?.id;
      if (!aid) continue;
      const key = `approval:${aid}`;
      if (!map.has(key)) {
        const ts = it.action?.createdAt ?? it.ts ?? Date.now();
        map.set(key, {
          id: key, urgency: "now", source: "approval",
          title: it.action?.summary || "助理操作待确认", summary: it.text || "点按确认或取消执行",
          createdAt: ts, updatedAt: ts, itemId: it.id, actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.approval,
        });
      }
    }
    return [...map.values()].sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
  }, [allLive, devices, pendingActions, remoteNeedsYou]);

  const totalNeedsYou = Math.max(unifiedNeedsYou.length, blockedAgents.length + pendingActions.length + (projectOverview?.totals.needs_you ?? 0));

  const statusLine = useMemo(
    () =>
      resolveWebAssistantStatusLine({
        pendingActionSummary: pendingActions[0]?.action?.summary ?? null,
        errorTitle: blockedAgents[0]?.errored ? agentTitle(blockedAgents[0]) : null,
        blockedTitle: blockedAgents[0] && !blockedAgents[0].errored ? agentTitle(blockedAgents[0]) : null,
        busy,
        busyLabel,
        workingCount: workingAgents.length,
        online,
      }),
    [blockedAgents, busy, busyLabel, online, pendingActions, workingAgents.length],
  );

  const workspace = `工作空间 · ${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个运行中`;
  const handleRoomDraftChange = (next: string) => {
    if (stillSelected() && !isBotRoomRemoving(activeRoomId)) setBotSideDraft(draftKey, next);
  };

  const handleSendRoom = async () => {
    if (!activeRoom || !roomDraft.trim() || !stillSelected() || sendingRoomId ||
        botSideSurfaceStore.get().draftByKey[draftKey] !== roomDraft || isBotRoomRemoving(activeRoomId)) return;
    const roomId = activeRoom.roomId, text = roomDraft.trim();
    try {
      await dispatchBotDraft(draftKey, { roomId, text },
        attempt => sendBotRoomMessage(roomId, text, attempt.requestId, true));
    } catch (err) {
      if (stillSelected()) toast((err as Error).message || "发送房间消息失败", true);
    }
  };

  const handleStopRoom = async (roomId: string) => {
    if (!stillSelected() || !activeRoom?.busy || activeRoomStopped || stopping.current.has(roomId)) return;
    stopping.current.add(roomId);
    try {
      await stopBotRoom(roomId, activeRoom, delivery?.status === "pending" ? delivery.requestId : undefined);
      if (stillSelected()) toast("已停止当前回复");
    } catch (err) {
      if (stillSelected()) toast((err as Error).message || "停止失败", true);
    } finally { stopping.current.delete(roomId); }
  };

  const handleDeleteRoom = async () => {
    setDeleteTarget(null);
    if (!activeRoom || !deleteTarget || sendingRoomId || isBotRoomRemoving(activeRoomId) || deleteTarget !== selection || !stillSelected()) return;
    try {
      // The store only closes this room if it is still selected when DELETE resolves.
      await deleteBotRoom(activeRoom.roomId);
    } catch (err) {
      if (stillSelected()) toast((err as Error).message || "删除房间失败", true);
    }
  };

  return (
    <div ref={rootRef} className="mp-exp-asst-root" data-handoff-phase={h5HandoffPhase !== "idle" ? h5HandoffPhase : undefined} data-testid="experimental-assistant-hub-web">
      <div
        className="mp-exp-asst-header"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) headerSwipeRef.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          const start = headerSwipeRef.current;
          headerSwipeRef.current = null;
          const t = e.changedTouches[0];
          if (!start || !t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          if (dx <= -28 && Math.abs(dx) > Math.abs(dy) * 1.35) setTeamOpen(true);
        }}
      >
        <div className="mp-exp-asst-row hp-hero-row">
          <div className="hp-left-actions">
            <PocketIconButton tooltip="团队与对话" active={Boolean(activeRoom)} onClick={() => setTeamOpen(true)}>
              <Users size={19} />
            </PocketIconButton>
            <PocketIconButton tooltip={workspace} data-testid="experimental-web-workspace-pill" onClick={() => setWorkspaceOpen(true)}>
              <Monitor size={19} />
              {onlineHosts.length ? <span className="hp-station-dot" aria-hidden /> : null}
            </PocketIconButton>
            <MobileQuotaStatusDotWeb testId="experimental-web-assistant-quota-dot" onOpen={() => setQuotasOpen(true)} />
          </div>
          {activeRoom ? (
            <PocketButton variant="ghost" className="hp-room mp-exp-handoff-header" onClick={() => setTeamOpen(true)}>
              <strong className="truncate">{roomTitle}</strong>
              <small className="truncate">{direct ? "专项助理 · 私聊" :
                activeRoom.memberBotIds.length + " 位助理 · " + REPLY_MODES.find(m => m.value === activeRoom.replyMode)?.label}</small>
            </PocketButton>
          ) : <span className="mp-exp-handoff-header"><PhoneAssistantHeroWeb name={assistantName} status={statusLine} workspace={workspace} onOpenChange={setHeroOpen} /></span>}
          <div className="hp-right-actions">
            <PocketIconButton
              tooltip="备忘录" aria-label="备忘录"
              data-testid="experimental-web-memo-btn" onClick={() => setMemoOpen(true)}
            >
              <BookOpen size={18} />
            </PocketIconButton>
            <PocketIconButton
              tooltip={statusLine} aria-label={`需要你，${totalNeedsYou} 项，${statusLine}`}
              className="hp-need" data-testid="experimental-web-needs-bell" onClick={() => setNeedsOpen(true)}
            >
              <Bell size={19} />
              {totalNeedsYou > 0 ? <span className="hp-need-dot" aria-hidden /> : null}
            </PocketIconButton>
          </div>
        </div>
        {quickRailItems.length > 1 ? (
          <nav
            className="mp-exp-quick-strip"
            aria-label="快速切换助理"
            data-testid="experimental-web-assistant-strip"
          >
            {quickRailItems.map((entry) => {
              const isSelected =
                entry.kind === "main"
                  ? !activeRoom
                  : Boolean(activeRoom?.kind === "direct" && activeRoom.directBotId === entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`mp-exp-quick-pill${isSelected ? " is-active" : ""}`}
                  data-testid={`exp-web-quick-switch-${entry.id}`}
                  aria-current={isSelected ? "page" : undefined}
                  onClick={() => {
                    if (entry.kind === "main") h5HandoffRef.current?.transitionTo(null);
                    else void openDirectSpecialist(entry.id, entry.failedRoomId ?? entry.targetRoomId);
                  }}
                >
                  {entry.kind === "main" ? (
                    <span className="aqr-main-plate is-sm" style={{ width: 20, height: 20 }}>
                      <img src={entry.avatarSrc} alt="" className="aqr-main-img" width={20} height={20} />
                    </span>
                  ) : (
                    <BotAvatarImg bot={entry.avatarSubject} size={20} status="idle" alt="" />
                  )}
                  <span className="truncate" style={{ maxWidth: 96 }}>{entry.name}</span>
                  {entry.status !== "idle" ? (
                    <span className={`mp-exp-quick-dot is-${entry.status}`} aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </nav>
        ) : null}
      </div>

      {activeRoom ? (
        <div className="mp-exp-room-stage">
          <div className="between mp-exp-room-bar">
            <PocketButton size="sm" variant="ghost" onClick={() => h5HandoffRef.current?.transitionTo(null)}>
              <ArrowLeft size={14} />
              返回 {assistantName} 主对话
            </PocketButton>
            <div className="row" style={{ gap: 6 }}>
              {activeRoomStopped ? (
                <span data-testid="experimental-web-room-stopped-badge">
                  <PocketBadge tone="warn">
                    已停止{activeRoom.stoppedThroughSequence ? ` #${activeRoom.stoppedThroughSequence}` : ""}
                  </PocketBadge>
                </span>
              ) : null}
              <PocketIconButton size="sm" disabled={removing || !!sendingRoomId} tooltip="删除房间" onClick={() => setDeleteTarget(selection)}>
                <Trash2 size={14} />
              </PocketIconButton>
            </div>
          </div>
          <div className="mp-scroll mp-exp-handoff-feed" style={{ paddingTop: 10 }}>
            <div className="stack" style={{ gap: 14 }}>
              {activeRoom.hasMoreMessages && activeRoom.nextBeforeSequence ? (
                <div style={{ display: "flex", justifyContent: "center" }}>
                  <PocketButton size="sm" variant="ghost" onClick={() => void loadBotRoomMessages(activeRoom.roomId, { beforeSequence: activeRoom.nextBeforeSequence })}>
                    加载更早消息
                  </PocketButton>
                </div>
              ) : null}
              {activeMessages.length === 0 ? (
                <div className="faint" style={{ textAlign: "center", padding: "24px 0", fontSize: 13 }}>
                  {direct ? "单独与这位助理讨论，不会发到群聊。" : "在「" + roomTitle + "」发送消息，团队助理会按设定模式协作回复。"}
                </div>
              ) : activeMessages.map((m, idx) => {
                const prev = idx > 0 ? activeMessages[idx - 1] : null;
                const sameSpeaker = Boolean(prev && prev.role === "bot" && m.role === "bot" && prev.botId && prev.botId === m.botId && prev.runStatus !== "failed");
                return (
                  <BotChatMessageRow
                    key={m.messageId || m.id}
                    msg={m}
                    bots={knownBots}
                    conversationKind={activeRoom.kind === "direct" ? "direct" : "group"}
                    sameSpeakerAsPrev={sameSpeaker}
                    density="mobile"
                    stopBoundary={Boolean(activeRoom.stoppedThroughSequence && m.sequence > 0 && m.sequence === activeRoom.stoppedThroughSequence)}
                  />
                );
              })}
              {activeLiveReplies.map((live) => (
                <BotChatLiveReplyRow
                  key={`live:${live.roomId}:${live.runId}`}
                  reply={live}
                  bots={knownBots}
                  conversationKind={activeRoom.kind === "direct" ? "direct" : "group"}
                  density="mobile"
                />
              ))}
              {activeRoom.busy && !activeRoomStopped && activeLiveReplies.length === 0 ? (
                <BotChatBusyIndicator label="正在等待协作助理回复…" />
              ) : null}
            </div>
          </div>
          {removing ? <small role="status">正在删除此会话，暂不可编辑。</small> : !direct && <div className="row" style={{ gap: 6, padding: "4px 12px", overflowX: "auto", flexShrink: 0 }}>
            {activeRoom.replyMode === "mentions" && <small className="faint" style={{ flexShrink: 0 }}>请先点名</small>}
            {knownBots.filter(bot => activeRoom.memberBotIds.includes(bot.projectId)).map(bot =>
              <PocketButton key={bot.projectId} size="sm" variant="soft" style={{ flexShrink: 0 }}
                title={`提及${bot.name} · ${bot.projectId}`} onClick={() => handleRoomDraftChange(appendBotRoomMention(roomDraft, bot.projectId))}>
                @{bot.name}{knownBots.some(other => other !== bot && other.name === bot.name) ? " · " + bot.projectId : ""}
              </PocketButton>)}
          </div>}
          {delivery?.status === "failed" ? <small role="alert" className="cb-error">未确认送达，重试会核对原请求。</small> : null}
          <PocketMobileComposerShellWeb progressLabel={activeRoom.busy && !activeRoomStopped && activeLiveReplies.length === 0 ? "协作助理正在处理…" : null}>
            <BotChatComposer key={draftKey}
              disabled={removing}
              draft={roomDraft}
              placeholder={`在「${roomTitle}」发消息…`}
              busy={Boolean(activeRoom.busy)}
              stopped={activeRoomStopped}
              sending={sendingRoomId === activeRoom.roomId}
              testPrefix="exp-web-room"
              density="mobile"
              onChange={handleRoomDraftChange}
              onSend={() => void handleSendRoom()}
              onStop={() => void handleStopRoom(activeRoom.roomId)}
            />
          </PocketMobileComposerShellWeb>
        </div>
      ) : (
        <div className="mp-exp-asst-body">
          <AssistantView phoneHeader parked={(typeof heroOpen === "boolean" && heroOpen) || (typeof teamOpen === "boolean" && teamOpen) || (typeof needsOpen === "boolean" && needsOpen) || (typeof workspaceOpen === "boolean" && workspaceOpen) || memoOpen} onOpenAgent={(k) => onOpenAgent(k, "chat")} />
        </div>
      )}

      {activeRoom && deleteTarget === selection && <PocketModal open title={direct ? "删除这段私聊？" : "删除协作房间？"}
        subtitle={`「${roomTitle}」的全部记录与草稿将被删除，无法恢复。${direct ? "其他话题不会被删除。" : "成员的私聊不受影响。"}`}
        onOpenChange={open => { if (!open) setDeleteTarget(null); }} width={360}>
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setDeleteTarget(null)}>取消</PocketButton>
          <PocketButton variant="danger" data-testid="exp-web-confirm-delete" onClick={() => void handleDeleteRoom()}>确认删除</PocketButton>
        </div>
      </PocketModal>}
      <PocketModal open={teamOpen} onOpenChange={(o) => { setTeamOpen(o); if (!o) setCreateRoomMode(false); }} title={createRoomMode ? "新建协作房间" : "团队与对话"}
        subtitle={createRoomMode ? "选择成员、主理人和回复方式" : "切换主助理、专职助理或多助理房间"} width={400}>
        {createRoomMode ? <WebRoomCreator key={rosterKey(knownBots)} bots={knownBots} close={room => {
          setCreateRoomMode(false);
          if (room) { h5HandoffRef.current?.commitImmediate(room.roomId); setTeamOpen(false); }
        }} /> : <div className="stack" style={{ gap: 8 }}>
          <button type="button" className={`mp-exp-modal-item${!activeRoom ? " active" : ""}`} onClick={() => { h5HandoffRef.current?.commitImmediate(null); setTeamOpen(false); }}>
            <span className="grow"><strong>{assistantName}（主助理）</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>全局调度、日常对话与提醒</span></span>
          </button>
          {(projectOverview?.projects ?? []).map((entry) => {
            const meta = quickRailItems.find((it) => it.id === entry.bot.projectId);
            const activeDirect = Boolean(activeRoom?.kind === "direct" && activeRoom.directBotId === entry.bot.projectId);
            return (
              <div key={entry.bot.projectId} className="row" style={{ gap: 6, alignItems: "center" }}>
                <button
                  type="button"
                  className={`mp-exp-modal-item${activeDirect ? " active" : ""}`}
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => void openDirectSpecialist(entry.bot.projectId, meta?.failedRoomId ?? meta?.targetRoomId)}
                >
                  <BotAvatarImg bot={entry.bot} size={28} status="idle" alt="" />
                  <span className="grow" style={{ minWidth: 0 }}>
                    <span className="row" style={{ gap: 6, alignItems: "center" }}>
                      <strong className="truncate">{entry.bot.name}</strong>
                      {meta && meta.status !== "idle" ? <span className={`mp-exp-quick-dot is-${meta.status}`} aria-hidden="true" /> : null}
                    </span>
                    <span className="faint truncate" style={{ display: "block", fontSize: 12 }}>
                      {meta?.statusText ? `${meta.roleLabel} · ${meta.statusText}` : `专职助理 · ${entry.counts.needs_you ?? 0} 项待处理`}
                    </span>
                  </span>
                  <ChevronRight size={15} className="faint" />
                </button>
                <PocketIconButton size="sm" data-testid={`exp-web-delete-bot-${entry.bot.projectId}`} aria-label={`删除${entry.bot.name}`} tooltip={`删除${entry.bot.name}`} onClick={() => setDeleteBotTarget({ id: entry.bot.projectId, name: entry.bot.name })}>
                  <Trash2 size={14} />
                </PocketIconButton>
              </div>
            );
          })}
          {rooms.map((room) => (
            <button key={room.roomId} type="button" className={`mp-exp-modal-item${activeRoom?.roomId === room.roomId ? " active" : ""}`} onClick={() => { h5HandoffRef.current?.commitImmediate(room.roomId); setTeamOpen(false); }}>
              <span className="grow"><strong>{label(room)}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>
                {room.kind === "direct" ? "私聊 · 不共享到多助理房间" : `多助理房间 · ${room.memberBotIds.length} 人 · ${REPLY_MODES.find(m => m.value === room.replyMode)?.label}`}
              </span></span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          <PocketButton variant="soft" onClick={() => setCreateRoomMode(true)}>
            <Plus size={15} />
            新建多助理协作房间
          </PocketButton>
        </div>}
      </PocketModal>

      <PocketModal open={needsOpen} onOpenChange={setNeedsOpen} title={`需要你 (${totalNeedsYou})`} subtitle="等待输入、待审批、助理请示、协作交接与定时提醒" width={400}>
        <div className="stack" style={{ gap: 8 }}>
          {unifiedNeedsYou.length === 0 ? (
            <div className="faint" style={{ textAlign: "center", padding: "18px 0", fontSize: 13 }}>当前没有阻塞项，运行平稳。</div>
          ) : unifiedNeedsYou.map((item) => {
            const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
            const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
            const approvalActionId = item.source === "approval" && item.id.startsWith("approval:") ? item.id.slice("approval:".length) : undefined;
            const matchingPending = approvalActionId ? pendingActions.find((it) => it.action?.id === approvalActionId) : undefined;
            if (matchingPending?.action?.id) {
              const aid = matchingPending.action.id;
              return (
                <div key={item.id} className="mp-exp-modal-item" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <PocketBadge tone="warn">{sourceLabel}</PocketBadge>
                    <strong className="truncate">{item.title}</strong>
                  </div>
                  {item.summary ? <span className="faint" style={{ fontSize: 12 }}>{item.summary}</span> : null}
                  <div className="row" style={{ justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid={`exp-web-needs-quick-edit-${item.id}`}
                      onClick={() => prefillInMainChat(buildQuickEditPrompt({ kind: "approval", title: item.title, summary: item.summary }))}
                    >
                      {QUICK_EDIT_BUTTON_LABEL}
                    </PocketButton>
                    <PocketButton size="sm" variant="ghost" onClick={() => void decideAssistantAction(aid, "cancel")}>取消</PocketButton>
                    <PocketButton size="sm" variant="primary" onClick={() => void decideAssistantAction(aid, "confirm")}>允许</PocketButton>
                  </div>
                </div>
              );
            }
            if (item.source === "schedule") {
              return (
                <div key={item.id} className="mp-exp-modal-item" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                    <strong className="truncate">{item.title}</strong>
                  </div>
                  <span className="faint truncate" style={{ fontSize: 12 }}>
                    {[item.spaceName, item.summary, relTime(item.createdAt)].filter(Boolean).join(" · ")}
                  </span>
                  <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid={`exp-web-needs-quick-edit-${item.id}`}
                      onClick={() => prefillInMainChat(buildQuickEditPrompt({ kind: "schedule", title: item.title, summary: item.summary }))}
                    >
                      {QUICK_EDIT_BUTTON_LABEL}
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        setNeedsOpen(false);
                        if (item.agentKey) onOpenAgent(item.agentKey, "chat");
                      }}
                    >
                      {actionLabel}
                    </PocketButton>
                  </div>
                </div>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className="mp-exp-modal-item"
                onClick={() => {
                  setNeedsOpen(false);
                  if (item.agentKey) onOpenAgent(item.agentKey, "chat");
                  else if (item.botId) openProjectBotDrawer(item.botId);
                }}
              >
                <span className="grow" style={{ minWidth: 0 }}>
                  <span className="row" style={{ gap: 6 }}>
                    <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                    <strong className="truncate">{item.title}</strong>
                  </span>
                  <span className="faint truncate" style={{ display: "block", fontSize: 12 }}>
                    {[item.spaceName, item.summary, relTime(item.createdAt)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span style={{ fontSize: 11.5, color: "var(--accent-text)", flexShrink: 0 }}>{actionLabel}</span>
                <ChevronRight size={15} className="faint" />
              </button>
            );
          })}
        </div>
      </PocketModal>

      <PocketModal open={workspaceOpen} onOpenChange={setWorkspaceOpen} title="实时工作空间" subtitle={`${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个会话运行中`} width={420}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="mp-seg" role="tablist" aria-label="工作空间视图">
            {(
              [
                { id: "sessions", label: "活跃会话" },
                { id: "browser", label: "浏览器" },
                { id: "desktop", label: "桌面" },
                { id: "files", label: "文件" },
              ] as const
            ).map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={workspaceTab === t.id} className={`mp-seg-btn${workspaceTab === t.id ? " active" : ""}`} onClick={() => setWorkspaceTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          {workspaceTab === "sessions" ? (
            [...blockedAgents, ...workingAgents].length > 0 ? [...blockedAgents, ...workingAgents].map((a) => (
              <button key={a.key} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); onOpenAgent(a.key, "chat"); }}>
                <span className="grow"><strong>{agentTitle(a)}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>{[devices[a.deviceId]?.name, agentSpace(a)].filter(Boolean).join(" · ")}</span></span>
                <ChevronRight size={15} className="faint" />
              </button>
            )) : <div className="faint" style={{ textAlign: "center", padding: 14, fontSize: 13 }}>当前没有活跃会话</div>
          ) : workspaceTab === "files" ? (
            allLive.slice(0, 6).map((a) => (
              <button key={a.key} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); if (onOpenWorkbench) onOpenWorkbench(a.key); else onOpenAgent(a.key, "chat"); }}>
                <Folder size={15} />
                <span className="grow truncate">{agentTitle(a)}</span>
                <ChevronRight size={15} className="faint" />
              </button>
            ))
          ) : (
            onlineHosts.map((h) => (
              <button key={h.id} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); void openPortalSurface(h.id, { kind: workspaceTab === "browser" ? "browser" : "window", title: h.name }).catch((e) => toast((e as Error).message || "打开远程视图失败", true)); }}>
                <Monitor size={15} />
                <span className="grow"><strong>{h.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>{workspaceTab === "browser" ? "查看该主机浏览器与窗口" : "打开该主机远程桌面"}</span></span>
                <ChevronRight size={15} className="faint" />
              </button>
            ))
          )}
        </div>
      </PocketModal>
      <PocketModal
        open={memoOpen}
        onOpenChange={(next) => {
          setMemoOpen(next);
          if (!next) setMemoEditing(false);
        }}
        title={`${assistantName} · 备忘录`}
        hideHeader={memoEditing}
        width={420}
      >
        <div style={{ height: "68vh", maxHeight: 560, display: "flex", flexDirection: "column" }}>
          <AssistantPhoneMemoTab
            assistantId="main"
            assistantName={assistantName}
            onEditingModeChange={setMemoEditing}
            onCloseStandalone={() => {
              setMemoOpen(false);
              setMemoEditing(false);
            }}
            onOpenAdvancedMemories={onOpenAdvancedMemories ? (ctx) => { setMemoOpen(false); setMemoEditing(false); onOpenAdvancedMemories(ctx); } : undefined}
          />
        </div>
      </PocketModal>
      {deleteBotTarget ? (
        <CollabBotDeleteModal
          botId={deleteBotTarget.id}
          botName={deleteBotTarget.name}
          onClose={() => setDeleteBotTarget(null)}
          onDeleted={() => {
            if (activeRoom?.kind === "direct" && activeRoom.directBotId === deleteBotTarget.id) h5HandoffRef.current?.commitImmediate(null);
          }}
        />
      ) : null}
      <MobileQuotaQuickSwitchSheetWeb open={quotasOpen} onOpenChange={setQuotasOpen} />
    </div>
  );
}
