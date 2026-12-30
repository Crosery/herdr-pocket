/**
 * Multi-bot collaboration rooms panel (`BotRoomPanel`), rendered inside `BotActivityPanel`.
 * Uses Pocket primitives exclusively: PocketCheckbox, PocketSelect, PocketButton, PocketInput, PocketBadge.
 */
import { memo, useEffect, useMemo, useState } from "react";
import { appendBotRoomMention } from "@herdr-pocket/protocol";
import { MessagesSquare, Plus, Send, Square, Trash2, Users } from "lucide-react";
import {
  BOT_REPLY_MODE_OPTIONS,
  EMPTY_BOT_ROOM_LIVE_REPLIES,
  botCollaborationStore,
  botRoomLiveStore,
  createBotRoom,
  deleteBotRoom,
  isBotRoomStopped,
  loadBotRoomMessages,
  resolveBotRoomSenderName,
  sendBotRoomMessage,
  startBotRoomMessageSync,
  stopBotRoom,
  subscribeOpenBotRoom,
  type BotRoomReplyMode,
} from "../lib/botCollaborationClient";
import { BotChatLiveReplyRow } from "./BotChatSurface";
import { botSideSurfaceStore, dispatchBotDraft, setBotSideDraft, useBotDraftDelivery } from "../lib/botLifecycle";
import type { ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { PocketBadge, PocketButton, PocketCheckbox, PocketInput, PocketSelect, fs, useToast, type SelectOption } from "./PocketUI";

export const BotRoomPanel = memo(function BotRoomPanel({
  bots,
}: {
  bots: readonly ExtendedProjectBotRecord[];
}) {
  const toast = useToast();
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const roomsLoading = botCollaborationStore.use((s) => s.roomsLoading);
  const activeRoomId = botCollaborationStore.use((s) => s.activeRoomId);

  const [creatingRoom, setCreatingRoom] = useState(false);
  const [roomName, setRoomName] = useState("");
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [leadBotId, setLeadBotId] = useState<string>("");
  const [replyMode, setReplyMode] = useState<BotRoomReplyMode>("lead");
  const [roomBusy, setRoomBusy] = useState(false);
  const [confirmDeleteRoomId, setConfirmDeleteRoomId] = useState<string | null>(null);

  useEffect(() => {
    if (creatingRoom && memberIds.length === 0 && bots.length > 0) {
      const defaults = bots.slice(0, 3).map((b) => b.projectId);
      setMemberIds(defaults);
      setLeadBotId(defaults[0] ?? "");
    }
  }, [creatingRoom, memberIds.length, bots]);

  const activeRoom = useMemo(
    () => rooms.find((r) => r.roomId === activeRoomId) ?? rooms[0] ?? null,
    [rooms, activeRoomId],
  );
  const roomStopped = useMemo(() => isBotRoomStopped(activeRoom), [activeRoom]);
  const draftKey = "room:" + (activeRoom?.roomId ?? "");
  const roomDraft = botSideSurfaceStore.use(s => s.draftByKey[draftKey] ?? "");
  const delivery = useBotDraftDelivery(draftKey);
  const liveReplies = botRoomLiveStore.use((s) =>
    activeRoom?.roomId ? s.byRoom[activeRoom.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES : EMPTY_BOT_ROOM_LIVE_REPLIES,
  );
  useEffect(() => subscribeOpenBotRoom(activeRoom?.roomId), [activeRoom?.roomId]);

  useEffect(() => {
    if (activeRoom?.roomId) void loadBotRoomMessages(activeRoom.roomId);
  }, [activeRoom?.roomId]);

  useEffect(() => {
    if (!activeRoom?.roomId || !activeRoom.busy || roomStopped) return undefined;
    return startBotRoomMessageSync(activeRoom.roomId);
  }, [activeRoom?.roomId, activeRoom?.busy, activeRoom?.sequence, roomStopped]);

  const leadOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "自动指定第一位成员" },
      ...bots.filter((b) => memberIds.includes(b.projectId)).map((b) => ({ value: b.projectId, label: b.name, swatches: [b.color] })),
    ],
    [bots, memberIds],
  );

  const handleCreateRoom = async () => {
    if (memberIds.length === 0) {
      toast("请至少勾选 1 位协作助理加入房间", true);
      return;
    }
    const cleanName = roomName.trim() || `${bots.find((b) => b.projectId === memberIds[0])?.name || "多助理"}协作房间`;
    setRoomBusy(true);
    try {
      await createBotRoom({
        name: cleanName,
        memberBotIds: memberIds,
        leadBotId: leadBotId && memberIds.includes(leadBotId) ? leadBotId : memberIds[0] ?? null,
        replyMode,
      });
      setRoomName("");
      setCreatingRoom(false);
      toast(`已创建协作房间「${cleanName}」`);
    } catch (err) {
      toast((err as Error).message || "创建协作房间失败", true);
    } finally {
      setRoomBusy(false);
    }
  };

  const handleSendRoomMessage = async () => {
    if (!activeRoom || roomBusy || !roomDraft.trim()) return;
    const state = botCollaborationStore.get();
    const current = state.rooms.find(r => r.roomId === state.activeRoomId) ?? state.rooms[0];
    if (current?.roomId !== activeRoom.roomId || botSideSurfaceStore.get().draftByKey[draftKey] !== roomDraft) return;
    if (delivery?.status === "pending") return;
    const text = roomDraft.trim();
    setRoomBusy(true);
    try {
      await dispatchBotDraft(draftKey, { roomId: activeRoom.roomId, text },
        d => sendBotRoomMessage(activeRoom.roomId, text, d.requestId, true));
    } catch (err) {
      toast((err as Error).message || "发送房间消息失败", true);
    } finally {
      setRoomBusy(false);
    }
  };

  const handleStopRoom = async () => {
    if (!activeRoom?.busy || roomStopped || roomBusy) return;
    setRoomBusy(true);
    try {
      await stopBotRoom(activeRoom.roomId, activeRoom);
      toast("已停止当前房间协作回复");
    } catch (err) {
      toast((err as Error).message || "停止失败", true);
    } finally {
      setRoomBusy(false);
    }
  };

  const handleDeleteRoom = async (roomId: string) => {
    setRoomBusy(true);
    try {
      await deleteBotRoom(roomId);
      setConfirmDeleteRoomId(null);
      toast("已删除该协作房间");
    } catch (err) {
      toast((err as Error).message || "删除协作房间失败", true);
    } finally {
      setRoomBusy(false);
    }
  };

  return (
    <div className="bot-room-layout" data-testid="bot-panel-rooms-view">
      <div className="bot-activity-section-head">
        <div className="bot-room-chip-bar">
          {rooms.map((r) => (
            <PocketButton
              key={r.roomId}
              size="sm"
              variant={activeRoom?.roomId === r.roomId ? "primary" : "soft"}
              data-testid={`bot-room-chip-${r.roomId}`}
              onClick={() => botCollaborationStore.set((prev) => ({ ...prev, activeRoomId: r.roomId }))}
            >
              <MessagesSquare size={12} />
              <span className="truncate" style={{ maxWidth: 130 }}>{r.name}</span>
            </PocketButton>
          ))}
        </div>
        <PocketButton
          size="sm"
          variant={creatingRoom ? "primary" : "soft"}
          data-testid="bot-room-new-toggle-btn"
          onClick={() => setCreatingRoom((v) => !v)}
        >
          <Plus size={12} />
          <span>{creatingRoom ? "收起新建" : "新建协作房间"}</span>
        </PocketButton>
      </div>

      {creatingRoom ? (
        <div className="bot-activity-section" data-testid="bot-room-create-form">
          <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>新建多助理协作房间</strong>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 8 }}>
            <PocketInput value={roomName} placeholder="房间名称（如：发布前联调）" data-testid="bot-room-name-input" onChange={(e) => setRoomName(e.target.value)} />
            <PocketSelect size="sm" ariaLabel="回复模式" value={replyMode} options={BOT_REPLY_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} onValueChange={(v) => setReplyMode(v as BotRoomReplyMode)} />
            <PocketSelect size="sm" ariaLabel="主控助理" value={leadBotId} options={leadOptions} onValueChange={setLeadBotId} />
          </div>
          <div style={{ fontSize: fs(11.5), color: "var(--muted)" }}>选择加入房间的协作助理：</div>
          {bots.length === 0 ? (
            <div style={{ fontSize: fs(12), color: "var(--muted)" }}>请先创建至少 1 位协作助理。</div>
          ) : (
            <div className="bot-room-members-grid">
              {bots.map((b) => {
                const checked = memberIds.includes(b.projectId);
                const toggleMember = (next: boolean) => {
                  setMemberIds((prev) => {
                    const updated = next ? [...new Set([...prev, b.projectId])] : prev.filter((id) => id !== b.projectId);
                    if (leadBotId === b.projectId && !next) setLeadBotId(updated[0] ?? "");
                    return updated;
                  });
                };
                return (
                  <div key={b.projectId} className="bot-room-member-check" onClick={() => toggleMember(!checked)}>
                    <PocketCheckbox checked={checked} ariaLabel={`选择成员 ${b.name}`} onCheckedChange={toggleMember} />
                    <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 99, background: b.color, flexShrink: 0 }} />
                    <span className="truncate">{b.name}</span>
                  </div>
                );
              })}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => setCreatingRoom(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" disabled={roomBusy || bots.length === 0} data-testid="bot-room-create-submit-btn" onClick={() => void handleCreateRoom()}>
              <span>{roomBusy ? "创建中…" : "创建房间"}</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      {activeRoom ? (
        <div className="bot-activity-section" data-testid="bot-room-active-view">
          <div className="bot-activity-section-head">
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
              <Users size={13.5} style={{ color: "var(--accent-text)" }} />
              <strong style={{ fontSize: fs(13), color: "var(--ink)" }}>{activeRoom.name}</strong>
              <PocketBadge tone="pink">{BOT_REPLY_MODE_OPTIONS.find((o) => o.value === activeRoom.replyMode)?.label ?? "主助理主导"}</PocketBadge>
              {roomStopped ? (
                <span data-testid="bot-room-stopped-badge">
                  <PocketBadge tone="warn">
                    已停止{activeRoom.stoppedThroughSequence ? ` (#${activeRoom.stoppedThroughSequence})` : ""}
                  </PocketBadge>
                </span>
              ) : activeRoom.busy ? (
                <PocketBadge tone="mint">协作中</PocketBadge>
              ) : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {activeRoom.busy && !roomStopped && <PocketButton size="sm" variant="soft" data-testid="bot-room-stop-btn" disabled={roomBusy} onClick={() => void handleStopRoom()}>
                <Square size={11} /><span>停止</span>
              </PocketButton>}
              <PocketButton size="sm" variant="ghost" aria-label="删除协作房间" onClick={() => setConfirmDeleteRoomId((cur) => (cur === activeRoom.roomId ? null : activeRoom.roomId))}>
                <Trash2 size={12.5} />
              </PocketButton>
            </div>
          </div>
          {confirmDeleteRoomId === activeRoom.roomId ? (
            <div className="inline-alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: fs(11.5) }}>确认删除协作房间「{activeRoom.name}」？</span>
              <div style={{ display: "flex", gap: 6 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setConfirmDeleteRoomId(null)}>取消</PocketButton>
                <PocketButton size="sm" variant="danger" onClick={() => void handleDeleteRoom(activeRoom.roomId)}>确认删除</PocketButton>
              </div>
            </div>
          ) : null}
          <div className="bot-room-chip-bar">
            {activeRoom.memberBotIds.map((id) => {
              const member = bots.find((b) => b.projectId === id);
              const label = member?.name || id;
              return (
                <button key={id} type="button" className="bot-preset-pill" disabled={!member} title={`点击插入 @${label} · ${id} 交接`} onClick={() => setBotSideDraft(draftKey, appendBotRoomMention(roomDraft, id))}>
                  <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 99, background: member?.color || "var(--primary)" }} />
                  <span>@{label} · {id}</span>
                  {activeRoom.leadBotId === id ? <span style={{ fontSize: fs(10), color: "var(--accent-text)" }}>主</span> : null}
                </button>
              );
            })}
          </div>
          <div className="bot-room-feed" data-testid="bot-room-messages">
            {activeRoom.hasMoreMessages && activeRoom.nextBeforeSequence ? (
              <div style={{ display: "flex", justifyContent: "center", paddingBottom: 4 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => void loadBotRoomMessages(activeRoom.roomId, { beforeSequence: activeRoom.nextBeforeSequence })}>
                  加载更早消息
                </PocketButton>
              </div>
            ) : null}
            {activeRoom.messages.length === 0 ? (
              <div style={{ fontSize: fs(12), color: "var(--muted)", padding: "10px 4px" }}>暂无消息，输入任务或点上方 @助理名 即可分配接力。</div>
            ) : activeRoom.messages.map((m) => {
              const senderLabel = resolveBotRoomSenderName(m, bots);
              const botMeta = m.botId ? bots.find((b) => b.projectId === m.botId) : undefined;
              const isStopBoundary = Boolean(activeRoom.stoppedThroughSequence && m.sequence > 0 && m.sequence === activeRoom.stoppedThroughSequence);
              return (
                <div key={m.messageId || m.id} className={`bot-room-msg${m.role === "user" ? " is-user" : ""}`}>
                  <div className="bot-room-msg-head">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      {botMeta ? <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 99, background: botMeta.color }} /> : null}
                      <strong>{senderLabel}</strong>
                    </span>
                    <span className="mono">
                      {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      {isStopBoundary ? " · 已停于此" : ""}
                    </span>
                  </div>
                  <div className="bot-room-msg-body">{m.text}</div>
                </div>
              );
            })}
            {liveReplies.map((live) => (
              <BotChatLiveReplyRow
                key={`live:${live.roomId}:${live.runId}`}
                reply={live}
                bots={bots}
                conversationKind="group"
                onStop={() => void handleStopRoom()}
              />
            ))}
          </div>
          <div className="bot-room-composer">
            <PocketInput value={roomDraft} placeholder="发送讨论内容，支持 @助理名 点名交接…" data-testid="bot-room-message-input" onChange={(e) => setBotSideDraft(draftKey, e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleSendRoomMessage(); } }} />
            <PocketButton size="sm" variant="primary" disabled={roomBusy || delivery?.status === "pending" || !roomDraft.trim()} data-testid="bot-room-send-btn" onClick={() => void handleSendRoomMessage()}>
              <Send size={12.5} /><span>发送</span>
            </PocketButton>
          </div>
        </div>
      ) : !creatingRoom ? (
        <div className="bot-activity-section">
          <div style={{ fontSize: fs(12.5), color: "var(--muted)" }}>
            {roomsLoading ? "正在加载协作房间…" : "还没有协作房间，点击「新建协作房间」把多位助理拉到一起讨论。"}
          </div>
        </div>
      ) : null}
    </div>
  );
});
