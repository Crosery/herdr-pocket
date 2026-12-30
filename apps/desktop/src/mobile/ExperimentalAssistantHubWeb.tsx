/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub for H5 / HarmonyOS (`mobileUiV3`).
 * Centered identity editing; team, live workspace and attention use independent actions.
 * Delegates Multi-Bot Rooms (`{ roomId, name, memberBotIds, leadBotId, replyMode }`) & 5-source `需要你` to `botCollaborationClient`.
 */
import { hasPromptEvidence, promptStatus } from "../lib/agentPromptEvidence";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bell, ChevronRight, Folder, Monitor, Plus, Square, Trash2, Users } from "lucide-react";
import type { BotRoomReplyMode, Device } from "@herdr-pocket/protocol";
import { BotChatBusyIndicator, BotChatComposer, BotChatLiveReplyRow, BotChatMessageRow } from "../components/BotChatSurface";
import { PhoneAssistantHeroWeb } from "../components/mobile/PhoneAssistantHeroWeb";
import "../styles/mobile-phone.css";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketModal, useToast } from "../components/PocketUI";
import { assistantStore, decideAssistantAction } from "../lib/assistant";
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

export type WebBotRoomReplyMode = "lead" | "all" | "mentions";
export type WebBotRoomRecord = BotRoomRecord;

const REPLY_MODES: ReadonlyArray<{ value: BotRoomReplyMode & WebBotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主理人回复" },
  { value: "mentions", label: "点名回复" },
  { value: "all", label: "全员回复" },
];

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
}: {
  onOpenAgent: (agentKey: string, tab?: "chat" | "term") => void;
  onOpenWorkbench?: (agentKey: string) => void;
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

  const [sendingRoomId, setSendingRoomId] = useState<string | null>(null);
  const [roomDraft, setRoomDraft] = useState("");
  const [teamOpen, setTeamOpen] = useState(false);
  const [needsOpen, setNeedsOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"sessions" | "browser" | "desktop" | "files">("sessions");
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomMode, setNewRoomMode] = useState<WebBotRoomReplyMode>("lead");

  const assistantName = customName?.trim() || "小羊";
  const online = link === "online" || Boolean(server && isMockServer(server));

  useEffect(() => {
    void loadProjectBotOverview();
    void loadNeedsYouSnapshot();
    void loadBotRooms();
  }, [server, link]);

  const activeRoom = activeRoomId ? rooms.find((r) => r.roomId === activeRoomId) ?? null : null;
  const activeMessages = activeRoom?.messages ?? [];
  const activeRoomStopped = isBotRoomStopped(activeRoom);
  const activeLiveReplies = botRoomLiveStore.use((s) => (activeRoom?.roomId ? s.byRoom[activeRoom.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES : EMPTY_BOT_ROOM_LIVE_REPLIES));
  const knownBots = useMemo<ExtendedProjectBotRecord[]>(
    () => (projectOverview?.projects ?? []).map((p) => p.bot as ExtendedProjectBotRecord),
    [projectOverview],
  );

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
  const handleCreateRoom = async () => {
    const memberBotIds = (projectOverview?.projects.map((p) => p.bot.projectId) ?? []).slice(0, 3);
    const leadBotId = memberBotIds[0] ?? null;
    try {
      const created = await createBotRoom({
        name: newRoomName.trim() || "多助理协作室",
        memberBotIds,
        leadBotId,
        replyMode: newRoomMode,
      });
      setActiveRoomId(created.roomId);
      setNewRoomName("");
      setCreateRoomMode(false);
      setTeamOpen(false);
    } catch (err) {
      toast((err as Error).message || "创建房间失败", true);
    }
  };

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
    setSendingRoomId(targetRoomId);
    try {
      await sendBotRoomMessage(targetRoomId, text);
    } catch (err) {
      if (activeRoomIdRef.current === targetRoomId && roomDraftVersionRef.current === sendVersion) {
        roomDraftVersionRef.current += 1;
        setRoomDraft(text);
      }
      toast((err as Error).message || "发送房间消息失败", true);
    } finally {
      setSendingRoomId(null);
    }
  };

  const handleStopRoom = async (roomId: string) => {
    try {
      await stopBotRoom(roomId);
      toast("已停止当前房间协作回复");
    } catch (err) {
      toast((err as Error).message || "停止失败", true);
    } finally {
      setSendingRoomId(null);
    }
  };

  const handleDeleteRoom = async (roomId: string) => {
    try {
      await deleteBotRoom(roomId);
      setActiveRoomId(null);
      toast("已删除该协作房间");
    } catch (err) {
      toast((err as Error).message || "删除房间失败", true);
    }
  };

  return (
    <div className="mp-exp-asst-root" data-testid="experimental-assistant-hub-web">
      <div className="mp-exp-asst-header">
        <div className="mp-exp-asst-row hp-hero-row">
          <div className="hp-left-actions">
            <PocketIconButton tooltip="团队与对话" active={Boolean(activeRoom)} onClick={() => setTeamOpen(true)}>
              <Users size={20} />
            </PocketIconButton>
            <PocketIconButton tooltip={workspace} data-testid="experimental-web-workspace-pill" onClick={() => setWorkspaceOpen(true)}>
              <Monitor size={20} />
              {onlineHosts.length ? <span className="hp-station-dot" aria-hidden /> : null}
            </PocketIconButton>
          </div>
          {activeRoom ? (
            <PocketButton variant="ghost" className="hp-room" onClick={() => setTeamOpen(true)}>
              <strong className="truncate">{activeRoom.name}</strong>
              <small className="truncate">{activeRoom.memberBotIds.length} 位助理 · {REPLY_MODES.find(m => m.value === activeRoom.replyMode)?.label}</small>
            </PocketButton>
          ) : <PhoneAssistantHeroWeb name={assistantName} status={statusLine} workspace={workspace} />}
          <PocketIconButton
            tooltip={statusLine} aria-label={`需要你，${totalNeedsYou} 项，${statusLine}`}
            className="hp-need" data-testid="experimental-web-needs-bell" onClick={() => setNeedsOpen(true)}
          >
            <Bell size={20} />
            {totalNeedsYou > 0 ? <span className="hp-need-dot" aria-hidden /> : null}
          </PocketIconButton>
        </div>
      </div>

      {activeRoom ? (
        <div className="mp-exp-room-stage">
          <div className="between mp-exp-room-bar">
            <PocketButton size="sm" variant="ghost" onClick={() => setActiveRoomId(null)}>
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
              ) : (
                <PocketButton size="sm" variant="soft" onClick={() => void handleStopRoom(activeRoom.roomId)}>
                  <Square size={12} />
                  停止
                </PocketButton>
              )}
              <PocketIconButton size="sm" tooltip="删除房间" onClick={() => void handleDeleteRoom(activeRoom.roomId)}>
                <Trash2 size={14} />
              </PocketIconButton>
            </div>
          </div>
          <div className="mp-scroll" style={{ paddingTop: 10 }}>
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
                  在「{activeRoom.name}」发送消息，团队助理会按设定模式协作回复。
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
                  onStop={() => void handleStopRoom(activeRoom.roomId)}
                />
              ))}
              {activeRoom.busy && !activeRoomStopped && activeLiveReplies.length === 0 ? (
                <BotChatBusyIndicator label="正在等待协作助理回复…" onStop={() => void handleStopRoom(activeRoom.roomId)} />
              ) : null}
            </div>
          </div>
          <BotChatComposer
            draft={roomDraft}
            placeholder={`在「${activeRoom.name}」发消息…`}
            busy={Boolean(activeRoom.busy || sendingRoomId === activeRoom.roomId)}
            stopped={activeRoomStopped}
            sending={sendingRoomId === activeRoom.roomId}
            testPrefix="exp-web-room"
            density="mobile"
            onChange={handleRoomDraftChange}
            onSend={() => void handleSendRoom()}
            onStop={() => void handleStopRoom(activeRoom.roomId)}
          />
        </div>
      ) : (
        <div className="mp-exp-asst-body">
          <AssistantView onOpenAgent={(k) => onOpenAgent(k, "chat")} />
        </div>
      )}

      <PocketModal open={teamOpen} onOpenChange={(o) => { setTeamOpen(o); if (!o) setCreateRoomMode(false); }} title="团队与对话" subtitle="切换主助理、专职助理或多助理房间" width={400}>
        <div className="stack" style={{ gap: 8 }}>
          <button type="button" className={`mp-exp-modal-item${!activeRoom ? " active" : ""}`} onClick={() => { setActiveRoomId(null); setTeamOpen(false); }}>
            <span className="grow"><strong>{assistantName}（主助理）</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>全局调度、日常对话与提醒</span></span>
          </button>
          {(projectOverview?.projects ?? []).map((entry) => (
            <button key={entry.bot.projectId} type="button" className="mp-exp-modal-item" onClick={() => { setTeamOpen(false); openProjectBotDrawer(entry.bot.projectId); }}>
              <span className="grow"><strong>{entry.bot.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>专职助理 · {entry.counts.needs_you ?? 0} 项待处理</span></span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          {rooms.map((room) => (
            <button key={room.roomId} type="button" className={`mp-exp-modal-item${activeRoom?.roomId === room.roomId ? " active" : ""}`} onClick={() => { setActiveRoomId(room.roomId); setTeamOpen(false); }}>
              <span className="grow"><strong>{room.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>多助理房间 · {room.memberBotIds.length} 人 · {REPLY_MODES.find((m) => m.value === room.replyMode)?.label}</span></span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          {createRoomMode ? (
            <div className="stack" style={{ gap: 8, paddingTop: 6, borderTop: "1px solid var(--divider)" }}>
              <PocketInput value={newRoomName} onChange={(e) => setNewRoomName(e.target.value)} placeholder="输入房间名称，例如：发版评审室" />
              <div className="mp-seg" role="tablist" aria-label="房间回复模式">
                {REPLY_MODES.map((m) => (
                  <button key={m.value} type="button" role="tab" aria-selected={newRoomMode === m.value} className={`mp-seg-btn${newRoomMode === m.value ? " active" : ""}`} onClick={() => setNewRoomMode(m.value)}>
                    {m.label}
                  </button>
                ))}
              </div>
              <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setCreateRoomMode(false)}>取消</PocketButton>
                <PocketButton size="sm" variant="primary" onClick={() => void handleCreateRoom()}>创建房间</PocketButton>
              </div>
            </div>
          ) : (
            <PocketButton variant="soft" onClick={() => setCreateRoomMode(true)}>
              <Plus size={15} />
              新建多助理协作房间
            </PocketButton>
          )}
        </div>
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
                  <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                    <PocketButton size="sm" variant="ghost" onClick={() => void decideAssistantAction(aid, "cancel")}>取消</PocketButton>
                    <PocketButton size="sm" variant="primary" onClick={() => void decideAssistantAction(aid, "confirm")}>允许</PocketButton>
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
    </div>
  );
}
