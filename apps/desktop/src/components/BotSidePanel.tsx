/**
 * Right-rail Collaborative Bot 1v1 Direct Chat & Multi-Bot Room side panel (`BotSidePanel`).
 * Uses Pocket UI primitives exclusively; zero emojis, zero native OS controls.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import {
  AlertCircle, ArrowDown, ArrowLeft, ArrowUpRight, FolderGit2, Maximize2, MessagesSquare,
  Minimize2, Plus, Terminal, Trash2, Users, X,
} from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import { resolveBotAvatarId, type BotAvatarId } from "../lib/botAvatars";
import {
  BOT_REPLY_MODE_OPTIONS, BOT_ROLE_KIND_LABELS, BOT_ROOM_BUSY_MESSAGE, EMPTY_BOT_ROOM_LIVE_REPLIES,
  NEEDS_YOU_DEFAULT_ACTIONS, NEEDS_YOU_SOURCE_LABELS, botCollaborationStore, botRoomLiveStore,
  createBotRoom, createBotRoomMessageRequestId, deleteBotRoom, isBotRoomBusyError,
  isBotRoomStopped, loadBotRoomMessages, matchLiveAgentsForBot, notifyBotRoomChanged, openDirectBotRoom,
  sendBotRoomMessage, startBotRoomMessageSync, stopBotRoom, subscribeOpenBotRoom,
  type BotRoomMessage, type BotRoomReplyMode, type NeedsYouItem,
} from "../lib/botCollaborationClient";
import {
  botSideSurfaceStore, goBackBotSideSurface, openBotRoomSideSurface,
  restoreBotSideDraftIfUnchanged, setBotSideDraft, setBotSideScrollTop,
  setBotSideSubTab, setBotSideWide,
} from "../lib/botLifecycle";
import { isImeComposingKeyEvent } from "../lib/composerKeys";
import { prefersReducedMotion } from "../lib/pipMotion";
import { listProjectItems, projectBotStore, updateProjectBot, type ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { agentSpace, liveStore } from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";
import { openAgentTab, setSelectedSpace, setWorkbenchMode } from "../shell/shellStore";
import { AssistantProjectProxyCard } from "./AssistantProjectProxyCard";
import { BotChatBusyIndicator, BotChatComposer, BotChatLiveReplyRow, BotChatMessageRow, botChatMessageReactKey } from "./BotChatSurface";
import {
  BotAvatarImg, BotAvatarPickerGrid, BotSpawnInlineCard,
  type BotAvatarVisualState, type BotSpawnInlineCardProps, type BotSpawnObservedStatus,
} from "./BotTeamRosterSection";
import {
  PocketBadge, PocketButton, PocketCheckbox, PocketIconButton, PocketInput,
  PocketSelect, fs, useToast, type SelectOption,
} from "./PocketUI";
import "../styles/bot-collaboration.css";

export { BotAvatarImg, BotAvatarPickerGrid, BotSpawnInlineCard };
export type { BotAvatarVisualState, BotSpawnInlineCardProps, BotSpawnObservedStatus };

const EDGE_SWIPE_ZONE_PX = 28;
const EDGE_SWIPE_COMMIT_PX = 84;
const EDGE_SWIPE_COMMIT_RATIO = 0.32;
const EDGE_SWIPE_MAX_Y_SLOPE = 0.7;

export const BotSidePanel = memo(function BotSidePanel({
  mode, canWide, onCloseCard,
}: {
  mode: "bot" | "room"; canWide: boolean; onCloseCard: () => void;
}) {
  const toast = useToast();
  const botId = botSideSurfaceStore.use((s) => s.botId);
  const roomIdState = botSideSurfaceStore.use((s) => s.roomId);
  const botSubTab = botSideSurfaceStore.use((s) => s.botSubTab);
  const wide = botSideSurfaceStore.use((s) => s.wide);
  const draftByKey = botSideSurfaceStore.use((s) => s.draftByKey);
  const scrollTopByKey = botSideSurfaceStore.use((s) => s.scrollTopByKey);
  const transitionOriginY = botSideSurfaceStore.use((s) => s.transitionOriginY);
  const openRequestSeq = botSideSurfaceStore.use((s) => s.openRequestSeq);

  const overview = projectBotStore.use((s) => s.overview);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const agents = liveStore.use((s) => s.agents);

  const bots = useMemo<ExtendedProjectBotRecord[]>(
    () => (overview?.projects ?? []).map((p) => p.bot as ExtendedProjectBotRecord).filter((b) => Boolean(b?.projectId)),
    [overview],
  );
  const activeBot = useMemo(() => bots.find((b) => b.projectId === botId) ?? bots[0] ?? null, [bots, botId]);
  const activeBotEntry = useMemo(
    () => (activeBot ? overview?.projects.find((p) => p.bot.projectId === activeBot.projectId) ?? null : null),
    [overview, activeBot],
  );
  const groupRooms = useMemo(() => rooms.filter((r) => r.kind !== "direct"), [rooms]);
  const directRoom = useMemo(
    () => (activeBot ? rooms.find((r) => r.kind === "direct" && r.directBotId === activeBot.projectId) ?? null : null),
    [rooms, activeBot],
  );
  const activeGroupRoom = useMemo(
    () => groupRooms.find((r) => r.roomId === roomIdState) ?? groupRooms[0] ?? null,
    [groupRooms, roomIdState],
  );

  const currentRoom = mode === "bot" ? directRoom : activeGroupRoom;
  const currentRoomId = currentRoom?.roomId ?? null;
  const currentLiveReplies = botRoomLiveStore.use((s) => (currentRoomId ? s.byRoom[currentRoomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES : EMPTY_BOT_ROOM_LIVE_REPLIES));
  const draftKey = mode === "bot" ? `direct:${activeBot?.projectId ?? "none"}` : `room:${activeGroupRoom?.roomId ?? "none"}`;
  const draft = draftByKey[draftKey] ?? "";

  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [busyNotice, setBusyNotice] = useState<string | null>(null);
  const [directError, setDirectError] = useState<string | null>(null);
  const [optimisticMsg, setOptimisticMsg] = useState<BotRoomMessage | null>(null);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomMembers, setNewRoomMembers] = useState<string[]>([]);
  const [newRoomLead, setNewRoomLead] = useState("");
  const [newRoomMode, setNewRoomMode] = useState<BotRoomReplyMode>("lead");
  const [confirmDeleteRoomId, setConfirmDeleteRoomId] = useState<string | null>(null);
  const [swipeDx, setSwipeDx] = useState(0);
  const [unseenBelow, setUnseenBelow] = useState(0);
  const swipeRef = useRef<{ pointerId: number; startX: number; startY: number; width: number; locked: boolean } | null>(null);

  const feedRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const pendingReqRef = useRef<{ key: string; text: string; requestId: string } | null>(null);

  const onPanelPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    if (relX > EDGE_SWIPE_ZONE_PX) return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest("button, input, textarea, a, [role='button']")) return;
    swipeRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, width: Math.max(240, rect.width), locked: false };
  }, []);

  const onPanelPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const s = swipeRef.current;
    if (!s || s.pointerId !== e.pointerId) return;
    const dx = e.clientX - s.startX;
    const dy = Math.abs(e.clientY - s.startY);
    if (!s.locked) {
      if (dx < 8) return;
      if (dy > dx * EDGE_SWIPE_MAX_Y_SLOPE) { swipeRef.current = null; return; }
      s.locked = true;
    }
    setSwipeDx(Math.max(0, Math.min(dx, s.width)));
  }, []);

  const finishPanelSwipe = useCallback((e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const s = swipeRef.current;
    if (!s || s.pointerId !== e.pointerId) return;
    const dx = e.clientX - s.startX;
    const shouldCommit = !cancelled && s.locked && dx >= Math.max(EDGE_SWIPE_COMMIT_PX, s.width * EDGE_SWIPE_COMMIT_RATIO);
    swipeRef.current = null;
    setSwipeDx(0);
    if (shouldCommit) goBackBotSideSurface();
  }, []);

  useEffect(() => {
    setAvatarPickerOpen(false);
    setBusyNotice(null);
    setDirectError(null);
    setOptimisticMsg(null);
    setUnseenBelow(0);
    followingRef.current = true;
    prevMsgCountRef.current = 0;
  }, [mode, activeBot?.projectId, activeGroupRoom?.roomId]);

  useEffect(() => subscribeOpenBotRoom(currentRoomId), [currentRoomId]);

  useEffect(() => {
    if (mode !== "bot" || !activeBot) return;
    let cancelled = false;
    void openDirectBotRoom(activeBot.projectId)
      .then((room) => {
        if (!cancelled && room) {
          setDirectError(null);
          if (room.busy && !isBotRoomStopped(room)) notifyBotRoomChanged(room.roomId);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error && err.message ? err.message : "打开直聊失败，请稍后重试";
        setDirectError(msg);
      });
    void listProjectItems(activeBot.projectId).catch(() => {});
    return () => { cancelled = true; };
  }, [mode, activeBot?.projectId]);

  useEffect(() => {
    if (mode !== "room" || !activeGroupRoom?.roomId) return;
    void loadBotRoomMessages(activeGroupRoom.roomId).catch(() => {});
  }, [mode, activeGroupRoom?.roomId]);

  const currentRoomStopped = useMemo(() => isBotRoomStopped(currentRoom), [currentRoom]);
  useEffect(() => {
    if (!currentRoomId || !currentRoom?.busy || currentRoomStopped) return undefined;
    if (mode === "bot") notifyBotRoomChanged(currentRoomId);
    return startBotRoomMessageSync(currentRoomId);
  }, [mode, currentRoomId, currentRoom?.busy, currentRoom?.sequence, currentRoom?.runRevision, currentRoomStopped]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const saved = scrollTopByKey[draftKey];
    el.scrollTop = typeof saved === "number" && saved > 0 ? saved : el.scrollHeight;
  }, [draftKey]);

  useEffect(() => {
    if (creatingRoom && newRoomMembers.length === 0 && bots.length > 0) {
      const defaults = bots.slice(0, 3).map((b) => b.projectId);
      setNewRoomMembers(defaults);
      setNewRoomLead(defaults[0] ?? "");
    }
  }, [creatingRoom, newRoomMembers.length, bots]);

  const boundAgents = useMemo<Agent[]>(() => (activeBot ? matchLiveAgentsForBot(activeBot, agents) : []), [activeBot, agents]);
  const botNeedsYouItems = useMemo(() => {
    if (!activeBot) return [];
    const pending = (itemsByProject[activeBot.projectId] ?? []).filter((it) => it.status === "needs_you");
    return pending.length > 0 ? pending : activeBotEntry?.latestNeedsYouItem ? [activeBotEntry.latestNeedsYouItem] : [];
  }, [activeBot, itemsByProject, activeBotEntry]);
  const extraBotNeedsYou = useMemo<NeedsYouItem[]>(() => {
    if (!activeBot) return [];
    const shown = new Set(botNeedsYouItems.map((it) => it.itemId));
    return (needsYou?.items ?? []).filter((it) => it.botId === activeBot.projectId && !(it.itemId && shown.has(it.itemId)));
  }, [activeBot, botNeedsYouItems, needsYou]);

  const jumpToAgent = useCallback((agent: Agent) => {
    setWorkbenchMode("work");
    const sp = agentSpace(agent);
    if (agent.deviceId && sp) setSelectedSpace(`${agent.deviceId}\u0000${sp}`);
    openAgentTab(agent.key, canUseChatUi(agent) ? "chat" : "term");
  }, []);

  const jumpToBoundSpace = useCallback((bot: ExtendedProjectBotRecord) => {
    setWorkbenchMode("work");
    const hitSpace = boundAgents[0] ? agentSpace(boundAgents[0]) : undefined;
    const spaceKey = bot.deviceId && bot.spaceName
      ? `${bot.deviceId}\u0000${bot.spaceName}`
      : boundAgents[0]?.deviceId && hitSpace ? `${boundAgents[0].deviceId}\u0000${hitSpace}` : null;
    if (spaceKey) setSelectedSpace(spaceKey);
    if (boundAgents[0]) {
      openAgentTab(boundAgents[0].key, canUseChatUi(boundAgents[0]) ? "chat" : "term");
      return;
    }
    toast(`「${bot.name}」对应空间暂无运行中的会话，已切换到工作台`);
  }, [boundAgents, toast]);

  const handleAvatarChange = async (nextAvatarId: BotAvatarId) => {
    if (!activeBot) return;
    setAvatarPickerOpen(false);
    try {
      await updateProjectBot(activeBot.projectId, { avatarId: nextAvatarId });
      toast(`已更换「${activeBot.name}」头像`);
    } catch { toast("更换头像失败，请稍后重试", true); }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setBusyNotice(null);
    setDirectError(null);
    setSending(true);
    let targetRoom = currentRoom;
    try {
      if (!targetRoom && mode === "bot" && activeBot) targetRoom = await openDirectBotRoom(activeBot.projectId);
    } catch (err) {
      setSending(false);
      const msg = err instanceof Error && err.message ? err.message : "打开直聊失败，请稍后重试";
      setDirectError(msg);
      toast(msg, true);
      return;
    }
    if (!targetRoom) { setSending(false); return; }

    const reqId = pendingReqRef.current && pendingReqRef.current.key === draftKey && pendingReqRef.current.text === text
      ? pendingReqRef.current.requestId
      : createBotRoomMessageRequestId(targetRoom.roomId);
    pendingReqRef.current = { key: draftKey, text, requestId: reqId };

    const clearedVersion = setBotSideDraft(draftKey, "");
    const optId = `opt:${reqId}`;
    followingRef.current = true;
    setUnseenBelow(0);
    setOptimisticMsg({
      id: optId, messageId: optId, requestId: reqId, roomId: targetRoom.roomId, sequence: (targetRoom.sequence ?? 0) + 1,
      role: "user", senderType: "user", senderId: "user", senderName: "你", text, createdAt: Date.now(),
    });
    try {
      await sendBotRoomMessage(targetRoom.roomId, text, { requestId: reqId });
      pendingReqRef.current = null;
      setOptimisticMsg(null);
      setBusyNotice(null);
    } catch (err) {
      setOptimisticMsg(null);
      restoreBotSideDraftIfUnchanged(draftKey, text, clearedVersion);
      if (isBotRoomBusyError(err)) {
        setBusyNotice(BOT_ROOM_BUSY_MESSAGE);
        toast(BOT_ROOM_BUSY_MESSAGE, true);
      } else {
        if (err && typeof err === "object" && (err as { code?: unknown }).code === "conflict") {
          pendingReqRef.current = null;
        }
        const msg = err instanceof Error && err.message ? `${err.message}，草稿已保留` : "发送消息失败，草稿已保留";
        toast(msg, true);
      }
    } finally { setSending(false); }
  };

  const handleStop = async () => {
    if (!currentRoom) return;
    try {
      await stopBotRoom(currentRoom.roomId);
      setBusyNotice(null);
      toast("已停止当前回复");
    } catch { toast("停止回复失败，请稍后重试", true); }
  };

  const handleCreateGroupRoom = async () => {
    if (newRoomMembers.length === 0) { toast("请至少选择 1 位协作助理", true); return; }
    const cleanName = newRoomName.trim() || `${bots.find((b) => b.projectId === newRoomMembers[0])?.name || "多助理"}协作房间`;
    try {
      const created = await createBotRoom({
        name: cleanName, memberBotIds: newRoomMembers,
        leadBotId: newRoomLead && newRoomMembers.includes(newRoomLead) ? newRoomLead : newRoomMembers[0] ?? null,
        replyMode: newRoomMode,
      });
      setNewRoomName("");
      setCreatingRoom(false);
      openBotRoomSideSurface(created.roomId);
      toast(`已创建协作房间「${cleanName}」`);
    } catch { toast("创建协作房间失败，请稍后重试", true); }
  };

  const handleDeleteGroupRoom = async (roomId: string) => {
    try {
      await deleteBotRoom(roomId);
      setConfirmDeleteRoomId(null);
      toast("已删除该协作房间");
    } catch { toast("删除协作房间失败，请稍后重试", true); }
  };

  const displayedMessages = useMemo(() => {
    const base = currentRoom?.messages ?? [];
    if (!optimisticMsg) return base;
    if (
      base.some(
        (m) =>
          (optimisticMsg.requestId && m.requestId === optimisticMsg.requestId) ||
          (m.role === "user" && m.text.trim() === optimisticMsg.text.trim() && m.createdAt >= optimisticMsg.createdAt - 5_000),
      )
    ) {
      return base;
    }
    return [...base, optimisticMsg];
  }, [currentRoom?.messages, optimisticMsg]);

  useEffect(() => {
    const el = feedRef.current;
    const count = displayedMessages.length;
    const prevCount = prevMsgCountRef.current;
    prevMsgCountRef.current = count;
    if (!el || count <= prevCount) return;
    if (followingRef.current) {
      el.scrollTop = el.scrollHeight;
      setUnseenBelow(0);
    } else if (prevCount > 0) {
      setUnseenBelow((n) => n + (count - prevCount));
    }
  }, [displayedMessages.length]);

  const handleFeedScroll = useCallback((el: HTMLDivElement) => {
    setBotSideScrollTop(draftKey, el.scrollTop);
    const distFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
    if (distFromBottom <= 14) {
      followingRef.current = true;
      setUnseenBelow(0);
    } else if (distFromBottom > 36) {
      followingRef.current = false;
    }
  }, [draftKey]);

  const jumpToLatest = useCallback(() => {
    const el = feedRef.current;
    followingRef.current = true;
    setUnseenBelow(0);
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const handlePanelKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingKeyEvent(e)) return;
    if (e.key !== "Escape") return;
    if (avatarPickerOpen) { e.stopPropagation(); setAvatarPickerOpen(false); return; }
    if (confirmDeleteRoomId) { e.stopPropagation(); setConfirmDeleteRoomId(null); return; }
    if (creatingRoom) { e.stopPropagation(); setCreatingRoom(false); }
  }, [avatarPickerOpen, confirmDeleteRoomId, creatingRoom]);

  const leadOptions = useMemo<SelectOption[]>(() => [
    { value: "", label: "默认第一位成员" },
    ...bots.filter((b) => newRoomMembers.includes(b.projectId)).map((b) => ({ value: b.projectId, label: b.name })),
  ], [bots, newRoomMembers]);

  const stageKey = mode === "bot" ? `bot:${activeBot?.projectId ?? "empty"}:${botSubTab}` : `room:${activeGroupRoom?.roomId ?? "empty"}`;
  const hasOriginSettle = !prefersReducedMotion() && typeof transitionOriginY === "number";
  const panelStyle: CSSProperties | undefined = swipeDx > 0
    ? { transform: `translate3d(${swipeDx}px, 0, 0)`, transition: "none" }
    : undefined;
  const wideToggleBtn = canWide ? (
    <PocketIconButton size="sm" tooltip={wide ? "收窄侧栏" : "扩宽侧栏"} data-testid="bot-side-wide-toggle" onClick={() => setBotSideWide(!wide)}>
      {wide ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
    </PocketIconButton>
  ) : null;

  if (mode === "bot") {
    const botStatus: BotAvatarVisualState =
      (activeBotEntry?.counts?.needs_you ?? 0) > 0 ? "needs_you" : directRoom?.busy || (activeBotEntry?.counts?.working ?? 0) > 0 ? "working" : "idle";
    const roleLabel = activeBot?.roleKind ? (BOT_ROLE_KIND_LABELS[activeBot.roleKind] ?? activeBot.roleKind) : "协作助理";
    const totalPending = botNeedsYouItems.length + extraBotNeedsYou.length;

    return (
      <div
        className={`bot-side-panel${swipeDx > 0 ? " is-swiping" : ""}`}
        style={panelStyle}
        data-testid="bot-side-panel"
        data-mode="bot"
        onKeyDown={handlePanelKeyDown}
        onPointerDown={onPanelPointerDown}
        onPointerMove={onPanelPointerMove}
        onPointerUp={(e) => finishPanelSwipe(e, false)}
        onPointerCancel={(e) => finishPanelSwipe(e, true)}
      >
        <div
          key={`head:${openRequestSeq}:${activeBot?.projectId ?? "none"}`}
          className={`bot-side-head${hasOriginSettle ? " has-origin-glide" : ""}`}
          data-testid="bot-side-head"
        >
          <button type="button" className="v3-dot-tea-back-btn" data-testid="bot-side-back-btn" onClick={goBackBotSideSurface}>
            <ArrowLeft size={14} aria-hidden="true" /><span>返回</span>
          </button>
          {activeBot ? (
            <div className="bot-side-identity">
              <button type="button" className="bot-side-avatar-trigger" data-testid="bot-side-avatar-btn" aria-label={`更换 ${activeBot.name} 的头像`} aria-expanded={avatarPickerOpen} title="点击更换头像" onClick={() => setAvatarPickerOpen((v) => !v)}>
                <BotAvatarImg bot={activeBot} size={36} status={botStatus} alt={activeBot.name} />
              </button>
              <div className="bot-side-identity-meta">
                <strong className="truncate">{activeBot.name}</strong>
                <span className="truncate">{roleLabel}</span>
              </div>
            </div>
          ) : <strong className="truncate">协作助理</strong>}
          <div className="bot-side-head-actions">
            {activeBot ? (
              <PocketButton size="sm" variant="soft" data-testid="bot-side-enter-space-btn" onClick={() => jumpToBoundSpace(activeBot)}>
                <ArrowUpRight size={12} /><span>一键进空间</span>
              </PocketButton>
            ) : null}
            {wideToggleBtn}
            <PocketIconButton size="sm" tooltip="收起侧栏卡片" onClick={onCloseCard}><X size={14} /></PocketIconButton>
          </div>
        </div>

        {activeBot && avatarPickerOpen ? (
          <div className="bot-side-avatar-popover" data-testid="bot-side-avatar-picker">
            <div className="bot-side-avatar-popover-head">
              <span>选择萌系头像（24 款）</span>
              <PocketIconButton size="sm" tooltip="收起头像选择" onClick={() => setAvatarPickerOpen(false)}><X size={12.5} /></PocketIconButton>
            </div>
            <BotAvatarPickerGrid selectedId={resolveBotAvatarId(activeBot)} onSelect={(id) => void handleAvatarChange(id)} testId="bot-side-avatar-grid" />
          </div>
        ) : null}

        <div className="bot-side-subtabs" role="tablist" aria-label="专职助理视图">
          <button type="button" role="tab" aria-selected={botSubTab === "chat"} className={`bot-side-subtab${botSubTab === "chat" ? " is-active" : ""}`} data-testid="bot-side-subtab-chat" onClick={() => setBotSideSubTab("chat")}>对话</button>
          <button type="button" role="tab" aria-selected={botSubTab === "activity"} className={`bot-side-subtab${botSubTab === "activity" ? " is-active" : ""}`} data-testid="bot-side-subtab-activity" onClick={() => setBotSideSubTab("activity")}>动态{totalPending > 0 ? ` (${totalPending})` : ""}</button>
        </div>

        <div key={stageKey} className="bot-side-stage">
          {!activeBot ? (
            <div className="bot-side-empty">未找到对应协作助理，点击左上角返回小队列表。</div>
          ) : botSubTab === "chat" ? (
            <>
              <div ref={feedRef} className="bot-side-feed" data-testid="bot-direct-messages" onScroll={(e) => handleFeedScroll(e.currentTarget)}>
                {directRoom?.hasMoreMessages && directRoom.nextBeforeSequence ? (
                  <div className="bot-side-load-more">
                    <PocketButton size="sm" variant="ghost" onClick={() => void loadBotRoomMessages(directRoom.roomId, { beforeSequence: directRoom.nextBeforeSequence })}>加载更早消息</PocketButton>
                  </div>
                ) : null}
                {displayedMessages.length === 0 ? (
                  <div className="bot-side-empty">
                    <BotAvatarImg bot={activeBot} size={46} status={botStatus} alt={activeBot.name} />
                    <strong>和「{activeBot.name}」1v1 直聊</strong>
                    <span>{activeBot.specialty || activeBot.soulSummary || "直接交代任务或确认进展，上下文与其他对话保持独立。"}</span>
                  </div>
                ) : displayedMessages.map((m) => (
                  <BotChatMessageRow
                    key={botChatMessageReactKey(m)}
                    msg={m}
                    bots={bots}
                    conversationKind="direct"
                    linkedAgent={boundAgents[0] ?? null}
                    stopBoundary={Boolean(directRoom?.stoppedThroughSequence && m.sequence > 0 && m.sequence === directRoom.stoppedThroughSequence)}
                  />
                ))}
                {currentLiveReplies.map((live) => (
                  <BotChatLiveReplyRow
                    key={`live:${live.roomId}:${live.runId}`}
                    reply={live}
                    bots={bots}
                    conversationKind="direct"
                    onStop={() => void handleStop()}
                  />
                ))}
                {directRoom?.busy && !currentRoomStopped && currentLiveReplies.length === 0 ? (
                  <BotChatBusyIndicator label={`正在等 ${activeBot.name} 回复…`} onStop={() => void handleStop()} />
                ) : null}
              </div>
              {unseenBelow > 0 ? (
                <button type="button" className="bot-side-jump-latest" data-testid="bot-side-jump-latest-btn" onClick={jumpToLatest}>
                  <ArrowDown size={12.5} aria-hidden="true" />
                  <span>回到最新{unseenBelow > 1 ? ` · ${unseenBelow}` : ""}</span>
                </button>
              ) : null}
              {directError ? <div className="bot-side-busy-banner" data-testid="bot-direct-error-banner" role="alert"><AlertCircle size={13} aria-hidden="true" /><span>{directError}</span></div> : null}
              {busyNotice ? <div className="bot-side-busy-banner" data-testid="bot-direct-busy-banner" role="alert"><AlertCircle size={13} aria-hidden="true" /><span>{busyNotice}</span></div> : null}
              <BotChatComposer
                draft={draft} placeholder={`发消息给 ${activeBot.name}…`} busy={Boolean(directRoom?.busy)} stopped={currentRoomStopped}
                sending={sending} testPrefix="bot-direct"
                onChange={(v) => { setBusyNotice(null); setDirectError(null); setBotSideDraft(draftKey, v); }}
                onSend={() => void handleSend()} onStop={() => void handleStop()}
              />
            </>
          ) : (
            <div className="bot-side-activity-scroll" data-testid="bot-side-activity-view">
              <div className="bot-side-card">
                <div className="bot-side-card-head">
                  <span className="bot-side-card-title"><AlertCircle size={13} /><span>需要你确认</span></span>
                  <PocketBadge tone={totalPending > 0 ? "warn" : "neutral"}>{totalPending}</PocketBadge>
                </div>
                {totalPending === 0 ? (
                  <span className="faint" style={{ fontSize: fs(11.5) }}>当前没有待拍板事项。</span>
                ) : (
                  <>
                    {botNeedsYouItems.map((it) => (
                      <AssistantProjectProxyCard key={`${activeBot.projectId}:${it.itemId}`} bot={activeBot} item={it} onEnterProject={(b) => jumpToBoundSpace(b as ExtendedProjectBotRecord)} />
                    ))}
                    {extraBotNeedsYou.map((it) => (
                      <div key={it.id} className="bot-activity-session-row">
                        <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                          <PocketBadge tone={it.urgency === "now" ? "warn" : "neutral"}>{NEEDS_YOU_SOURCE_LABELS[it.source]}</PocketBadge>
                          <strong className="truncate" style={{ fontSize: fs(12) }}>{it.title}</strong>
                        </div>
                        <PocketButton size="sm" variant="soft" onClick={() => jumpToBoundSpace(activeBot)}><span>{it.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[it.source]}</span></PocketButton>
                      </div>
                    ))}
                  </>
                )}
              </div>
              <div className="bot-side-card">
                <div className="bot-side-card-head"><span className="bot-side-card-title"><FolderGit2 size={13} /><span>绑定空间与会话</span></span></div>
                <span className="mono truncate" style={{ fontSize: fs(11), color: "var(--muted)" }}>{activeBot.spaceName ? `${activeBot.spaceName} · ${activeBot.repoPath}` : activeBot.repoPath}</span>
                {boundAgents.length === 0 ? (
                  <span className="faint" style={{ fontSize: fs(11.5) }}>该空间暂无运行中的终端会话。</span>
                ) : boundAgents.map((a) => (
                  <div key={a.key} className="bot-activity-session-row">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <Terminal size={12.5} aria-hidden="true" /><strong className="truncate" style={{ fontSize: fs(12) }}>{a.title || a.localId}</strong>
                    </div>
                    <PocketButton size="sm" variant="soft" onClick={() => jumpToAgent(a)}><ArrowUpRight size={12} /><span>直达</span></PocketButton>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`bot-side-panel${swipeDx > 0 ? " is-swiping" : ""}`}
      style={panelStyle}
      data-testid="bot-side-panel"
      data-mode="room"
      onKeyDown={handlePanelKeyDown}
      onPointerDown={onPanelPointerDown}
      onPointerMove={onPanelPointerMove}
      onPointerUp={(e) => finishPanelSwipe(e, false)}
      onPointerCancel={(e) => finishPanelSwipe(e, true)}
    >
      <div
        key={`room-head:${openRequestSeq}:${activeGroupRoom?.roomId ?? "none"}`}
        className={`bot-side-head${hasOriginSettle ? " has-origin-glide" : ""}`}
        data-testid="bot-room-side-head"
      >
        <button type="button" className="v3-dot-tea-back-btn" data-testid="bot-side-back-btn" onClick={goBackBotSideSurface}>
          <ArrowLeft size={14} aria-hidden="true" /><span>返回</span>
        </button>
        <div className="bot-side-identity">
          {activeGroupRoom ? (
            <div className="bot-avatar-stack" aria-hidden="true">
              {activeGroupRoom.memberBotIds.slice(0, 3).map((id) => <BotAvatarImg key={id} bot={bots.find((b) => b.projectId === id)} size={24} />)}
            </div>
          ) : <Users size={15} aria-hidden="true" />}
          <div className="bot-side-identity-meta">
            <strong className="truncate">{activeGroupRoom?.name || "协作房间"}</strong>
            <span className="truncate">{activeGroupRoom ? `${activeGroupRoom.memberBotIds.length} 位成员` : `${groupRooms.length} 个房间`}</span>
          </div>
        </div>
        <div className="bot-side-head-actions">
          <PocketIconButton size="sm" tooltip={creatingRoom ? "收起新建" : "新建协作房间"} data-testid="bot-side-room-new-btn" onClick={() => setCreatingRoom((v) => !v)}><Plus size={14} /></PocketIconButton>
          {wideToggleBtn}
          <PocketIconButton size="sm" tooltip="收起侧栏卡片" onClick={onCloseCard}><X size={14} /></PocketIconButton>
        </div>
      </div>

      {groupRooms.length > 0 ? (
        <div className="bot-side-room-chips">
          {groupRooms.map((r) => (
            <PocketButton key={r.roomId} size="sm" variant={activeGroupRoom?.roomId === r.roomId ? "primary" : "soft"} data-testid={`bot-side-room-chip-${r.roomId}`} onClick={() => openBotRoomSideSurface(r.roomId)}>
              <MessagesSquare size={11.5} /><span className="truncate" style={{ maxWidth: 110 }}>{r.name}</span>
            </PocketButton>
          ))}
        </div>
      ) : null}

      {creatingRoom ? (
        <div className="bot-side-card" data-testid="bot-side-room-create-form" style={{ margin: "8px 12px 0" }}>
          <strong style={{ fontSize: fs(12) }}>新建多助理协作房间</strong>
          <PocketInput value={newRoomName} placeholder="房间名称（如：发布前联调）" data-testid="bot-side-room-name-input" onChange={(e) => setNewRoomName(e.target.value)} />
          <div className="bot-side-inline-row">
            <PocketSelect size="sm" ariaLabel="回复模式" value={newRoomMode} options={BOT_REPLY_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} onValueChange={(v) => setNewRoomMode(v as BotRoomReplyMode)} />
            <PocketSelect size="sm" ariaLabel="主控助理" value={newRoomLead} options={leadOptions} onValueChange={setNewRoomLead} />
          </div>
          <div className="bot-room-members-grid">
            {bots.map((b) => {
              const checked = newRoomMembers.includes(b.projectId);
              const toggle = (next: boolean) => setNewRoomMembers((prev) => {
                const updated = next ? [...new Set([...prev, b.projectId])] : prev.filter((id) => id !== b.projectId);
                if (newRoomLead === b.projectId && !next) setNewRoomLead(updated[0] ?? "");
                return updated;
              });
              return (
                <div key={b.projectId} className="bot-room-member-check" onClick={() => toggle(!checked)}>
                  <PocketCheckbox checked={checked} ariaLabel={`选择成员 ${b.name}`} onCheckedChange={toggle} />
                  <BotAvatarImg bot={b} size={20} alt={b.name} /><span className="truncate">{b.name}</span>
                </div>
              );
            })}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => setCreatingRoom(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" data-testid="bot-side-room-create-submit" onClick={() => void handleCreateGroupRoom()}>创建房间</PocketButton>
          </div>
        </div>
      ) : null}

      <div key={stageKey} className="bot-side-stage">
        {!activeGroupRoom ? (
          <div className="bot-side-empty"><strong>还没有协作房间</strong><span>点右上角 + 把多位协作助理拉进同一讨论空间。</span></div>
        ) : (
          <>
            <div className="bot-side-mention-bar">
              {activeGroupRoom.memberBotIds.map((id) => {
                const member = bots.find((b) => b.projectId === id);
                const label = member?.name || id;
                return (
                  <button key={id} type="button" className="bot-preset-pill" onClick={() => setBotSideDraft(draftKey, `${draft}${draft && !draft.endsWith(" ") ? " " : ""}@${label} `)}>
                    <BotAvatarImg bot={member} size={18} alt={label} /><span>@{label}</span>
                  </button>
                );
              })}
              <span className="grow" />
              <PocketIconButton size="sm" tooltip="删除协作房间" onClick={() => setConfirmDeleteRoomId((cur) => (cur === activeGroupRoom.roomId ? null : activeGroupRoom.roomId))}>
                <Trash2 size={12.5} />
              </PocketIconButton>
            </div>
            {confirmDeleteRoomId === activeGroupRoom.roomId ? (
              <div className="inline-alert" style={{ margin: "0 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: fs(11.5) }}>确认删除房间「{activeGroupRoom.name}」？</span>
                <div style={{ display: "flex", gap: 6 }}>
                  <PocketButton size="sm" variant="ghost" onClick={() => setConfirmDeleteRoomId(null)}>取消</PocketButton>
                  <PocketButton size="sm" variant="danger" onClick={() => void handleDeleteGroupRoom(activeGroupRoom.roomId)}>删除</PocketButton>
                </div>
              </div>
            ) : null}
            <div ref={feedRef} className="bot-side-feed" data-testid="bot-room-side-messages" onScroll={(e) => handleFeedScroll(e.currentTarget)}>
              {displayedMessages.length === 0 ? (
                <div className="bot-side-empty">暂无消息，输入讨论内容或点上方 @成员名 交接任务。</div>
              ) : displayedMessages.map((m, idx) => {
                const prev = idx > 0 ? displayedMessages[idx - 1] : null;
                const sameSpeaker = Boolean(prev && prev.role === "bot" && m.role === "bot" && prev.botId && prev.botId === m.botId && prev.runStatus !== "failed");
                return (
                  <BotChatMessageRow
                    key={botChatMessageReactKey(m)}
                    msg={m}
                    bots={bots}
                    conversationKind="group"
                    sameSpeakerAsPrev={sameSpeaker}
                    stopBoundary={Boolean(activeGroupRoom.stoppedThroughSequence && m.sequence > 0 && m.sequence === activeGroupRoom.stoppedThroughSequence)}
                  />
                );
              })}
              {currentLiveReplies.map((live) => (
                <BotChatLiveReplyRow
                  key={`live:${live.roomId}:${live.runId}`}
                  reply={live}
                  bots={bots}
                  conversationKind="group"
                  onStop={() => void handleStop()}
                />
              ))}
              {activeGroupRoom.busy && !currentRoomStopped && currentLiveReplies.length === 0 ? (
                <BotChatBusyIndicator label="协作助理正在处理回复…" onStop={() => void handleStop()} />
              ) : null}
            </div>
            {unseenBelow > 0 ? (
              <button type="button" className="bot-side-jump-latest" data-testid="bot-side-jump-latest-btn" onClick={jumpToLatest}>
                <ArrowDown size={12.5} aria-hidden="true" />
                <span>回到最新{unseenBelow > 1 ? ` · ${unseenBelow}` : ""}</span>
              </button>
            ) : null}
            {busyNotice ? <div className="bot-side-busy-banner" role="alert"><AlertCircle size={13} aria-hidden="true" /><span>{busyNotice}</span></div> : null}
            <BotChatComposer
              draft={draft} placeholder="发送讨论内容，支持 @助理名…" busy={Boolean(activeGroupRoom.busy)} stopped={currentRoomStopped}
              sending={sending} testPrefix="bot-room-side"
              onChange={(v) => { setBusyNotice(null); setBotSideDraft(draftKey, v); }}
              onSend={() => void handleSend()} onStop={() => void handleStop()}
            />
          </>
        )}
      </div>
    </div>
  );
});
