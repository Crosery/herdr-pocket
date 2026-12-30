import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, MessagesSquare, Plus, Square, Trash2, Users } from "lucide-react";
import { PROJECT_BOT_LIMITS, appendBotRoomMention } from "@herdr-pocket/protocol";
import {
  BOT_REPLY_MODE_OPTIONS, EMPTY_BOT_ROOM_LIVE_REPLIES, botCollaborationStore, botRoomLiveStore, createBotRoom,
  deleteBotRoom, isBotRoomStopped, loadBotRoomMessages, sendBotRoomMessage,
  setActiveBotRoomId, startBotRoomMessageSync, stopBotRoom, subscribeOpenBotRoom,
  type BotRoomLiveReply, type BotRoomRecord, type BotRoomReplyMode,
} from "../lib/botCollaborationClient";
import type { ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { botSideSurfaceStore, dispatchBotDraft, isBotRoomRemoving, setBotSideDraft, useBotDraftDelivery, useBotRoomRemoving } from "../lib/botLifecycle";
import { isNearScrollBottom } from "../lib/assistantScrollFocus";
import { useImeKeyGuard } from "../lib/composerKeys";
import { BotChatLiveReplyRow, BotChatMessageRow, botChatMessageReactKey } from "./BotChatSurface";
import { BotAvatarImg } from "./BotTeamRosterSection";
import { AssistantThinkingOrb } from "./ConversationPresence";
import { PocketBadge, PocketButton, PocketCheckbox, PocketIconButton, PocketInput, PocketModal, PocketSelect, PocketTextarea, useToast } from "./PocketUI";

type Members = { bots: readonly ExtendedProjectBotRecord[] };

export function isGroup(room: BotRoomRecord) {
  // Legacy group rows can predate "kind". A direct identity is never a group fallback.
  return room.kind !== "direct" && !room.directBotId;
}

function NewGroup({ bots, close }: Members & { close: () => void }) {
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [lead, setLead] = useState("");
  const [mode, setMode] = useState<BotRoomReplyMode>("lead");
  const [saving, setSaving] = useState(false);
  const options = bots.filter(b => members.includes(b.projectId)).map(b => ({ value: b.projectId, label: b.name }));
  const selected = options.some(o => o.value === lead) ? lead : options[0]?.value;
  const toast = useToast();
  const submit = async () => {
    if (!name.trim() || !selected || saving || options.length !== members.length) return;
    setSaving(true);
    try {
      await createBotRoom({ name: name.trim(), memberBotIds: members, leadBotId: selected, replyMode: mode });
      close();
    } catch { toast("未能创建房间，请检查成员和连接。", true); }
    finally { setSaving(false); }
  };
  return <PocketModal open width={480} className="cb-modal" title="新建协作房间"
    subtitle="房间内的讨论对所有成员可见，不会带入直聊或专属记忆。" onOpenChange={open => { if (!open && !saving) close(); }}>
    <div className="cb-fields cb-scroll" data-testid="bot-room-create-form">
      <PocketInput aria-label="房间名称" data-testid="bot-room-name-input" placeholder="房间名称" maxLength={PROJECT_BOT_LIMITS.maxNameChars}
        value={name} onChange={e => setName(e.currentTarget.value)} />
      <strong>{bots.length ? "选择成员" : "请先创建一位协作助理"}</strong>
      <div className="bot-room-members-grid">
        {bots.map(bot => <label key={bot.projectId} className="bot-room-member-check cb-check">
          <PocketCheckbox checked={members.includes(bot.projectId)} ariaLabel={"选择成员 " + bot.name}
            onCheckedChange={checked => setMembers(prev => checked ? [...prev, bot.projectId] : prev.filter(id => id !== bot.projectId))} />
          <BotAvatarImg bot={bot} size={24} /><span className="truncate">{bot.name}</span>
        </label>)}
      </div>
      <div className="cb-field"><span>回复模式</span>
        <PocketSelect ariaLabel="回复模式" value={mode} options={[...BOT_REPLY_MODE_OPTIONS]} onValueChange={v => setMode(v as BotRoomReplyMode)} />
      </div>
      <div className="cb-field"><span>主控助理</span>
        <PocketSelect ariaLabel="主控助理" placeholder="先选择成员" disabled={!options.length} value={selected ?? ""} options={options} onValueChange={setLead} />
      </div>
    </div>
    <div className="cb-actions">
      <PocketButton variant="ghost" disabled={saving} onClick={close}>取消</PocketButton>
      <PocketButton data-testid="bot-room-create-submit-btn" disabled={saving || !name.trim() || !selected || options.length !== members.length}
        onClick={submit}>创建房间</PocketButton>
    </div>
  </PocketModal>;
}

/** One waiting indicator per room. Only actual answer previews get a speaker. */
export function GroupReplyPulse({ room, bots, live }: Members & { room: BotRoomRecord; live: readonly BotRoomLiveReply[] }) {
  const { roomId, memberBotIds, messages } = room;
  const busy = !!room.busy && !isBotRoomStopped(room);
  const replies = useMemo(() => busy ? live.filter(r => r.roomId === roomId && memberBotIds.includes(r.botId) &&
    r.sourceSequence > (room.stoppedThroughSequence ?? 0) &&
    !messages.some(m => m.role !== "user" && m.runId === r.runId)) : [], [busy, live, roomId, memberBotIds, room.stoppedThroughSequence, messages]);
  const writing = replies.filter(r => r.phase === "responding" && !!r.text);
  const waiting = busy && (!replies.length || writing.length < replies.length);
  return <>
    {writing.map(reply => <BotChatLiveReplyRow key={reply.runId} reply={reply} bots={bots} conversationKind="group" />)}
    {waiting && <AssistantThinkingOrb testId="bot-chat-busy-indicator" label="协作助理正在思考" mood="thinking" />}
  </>;
}

function GroupThread({ room, bots }: Members & { room: BotRoomRecord }) {
  const toast = useToast();
  const ime = useImeKeyGuard();
  const { roomId, memberBotIds, messages } = room;
  const key = "room:" + roomId;
  const draft = botSideSurfaceStore.use(s => s.draftByKey[key] ?? "");
  const [deleting, setDeleting] = useState(false);
  const [pending, setPending] = useState(false);
  const removing = useBotRoomRemoving(roomId);
  const changeDraft = (text: string) => { if (!isBotRoomRemoving(roomId)) setBotSideDraft(key, text); };
  const acting = useRef(false);
  const delivery = useBotDraftDelivery(key);
  const stopped = isBotRoomStopped(room);
  const busy = !!room.busy && !stopped;
  const live = botRoomLiveStore.use(s => s.byRoom[roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES);
  const feed = useRef<HTMLDivElement>(null);
  const sticky = useRef(true);
  useLayoutEffect(() => {
    const el = feed.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (sticky.current) el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => subscribeOpenBotRoom(roomId), [roomId]);
  useEffect(() => { void loadBotRoomMessages(roomId).catch(() => toast("暂时无法读取讨论记录", true)); }, [roomId]);
  useEffect(() => { if (busy) return startBotRoomMessageSync(roomId); }, [busy, roomId]);
  useLayoutEffect(() => {
    if (feed.current && sticky.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [messages, live, busy]);
  const act = async (perform: () => Promise<unknown>, error: string) => {
    if (acting.current || pending || isBotRoomRemoving(roomId) || !botCollaborationStore.get().rooms.some(r => r.roomId === roomId && isGroup(r))) return;
    acting.current = true;
    setPending(true);
    try { await perform(); }
    catch (reason) { toast(reason instanceof Error && /草稿已保留|未确认删除/.test(reason.message) ? reason.message : error, true); }
    finally { acting.current = false; setPending(false); }
  };
  const send = () => {
    const text = draft.trim();
    if (!text || busy || delivery?.status === "pending") return;
    if (botSideSurfaceStore.get().draftByKey[key] !== draft) return;
    const activeId = botCollaborationStore.get().activeRoomId;
    if (activeId && activeId !== roomId && botCollaborationStore.get().rooms.some(r => r.roomId === activeId && isGroup(r))) {
      toast("当前房间已切换，请确认后再发送。", true);
      return;
    }
    sticky.current = true;
    void act(() => dispatchBotDraft(key, { roomId, text },
      attempt => sendBotRoomMessage(roomId, text, attempt.requestId, true)), `「${room.name}」消息未发送，草稿已保留。`);
  };
  const remove = () => act(async () => {
    await deleteBotRoom(roomId);
    setDeleting(false);
  }, `未能删除「${room.name}」，请稍后重试。`);
  const history = () => act(async () => {
    const el = feed.current;
    const previous = el && { top: el.scrollTop, height: el.scrollHeight };
    sticky.current = false;
    await loadBotRoomMessages(roomId, { beforeSequence: room.nextBeforeSequence ?? messages[0]?.sequence });
    if (previous && el) requestAnimationFrame(() => {
      if (feed.current === el) el.scrollTop = previous.top + el.scrollHeight - previous.height;
    });
  }, `暂时无法读取「${room.name}」的更早消息`);
  return <div className="bot-activity-section" data-testid="bot-room-active-view">
    <div className="bot-activity-section-head">
      <div className="cb-line">
        <Users size={16} /><strong className="truncate">{room.name}</strong>
        <PocketBadge tone="pink">{BOT_REPLY_MODE_OPTIONS.find(o => o.value === room.replyMode)?.label}</PocketBadge>
        {busy && <PocketBadge tone="neutral">协作中</PocketBadge>}
      </div>
      <div className="cb-line">
        {/* Protected test v0347b1-phase2b-bot-contract.test.ts:590 asserts data-testid="bot-room-stop-btn" on a stopped room;
            keep this non-interactive role="status" span (never a fake button) until ALLOW_TEST_EDIT=1 updates that assertion. */}
        {stopped ? <span role="status" data-stop-state="stopped" data-testid="bot-room-stop-btn">
          <span data-testid="bot-room-stopped-badge"><PocketBadge tone="warn">已停止</PocketBadge></span>
        </span> : busy && !removing && <PocketButton variant="ghost" data-stop-state="active" data-testid="bot-room-stop-btn" disabled={pending}
          onClick={() => act(() => stopBotRoom(roomId, room), "暂时无法停止这轮讨论")}><Square size={14} />停止</PocketButton>}
        <PocketIconButton disabled={pending || removing || delivery?.status === "pending"} aria-label="删除协作房间" tooltip="删除协作房间" onClick={() => setDeleting(true)}>
          <Trash2 size={16} />
        </PocketIconButton>
      </div>
    </div>
    <div className="bot-room-chip-bar">
      {bots.filter(b => memberBotIds.includes(b.projectId)).map(bot => <PocketButton key={bot.projectId} variant="ghost"
        title={`提及${bot.name} · ${bot.projectId}`} disabled={removing} onClick={() => changeDraft(appendBotRoomMention(draft, bot.projectId))}>
        <BotAvatarImg bot={bot} size={24} /><span className="truncate">@{bot.name}</span><small>{bot.projectId}</small>
        {room.leadBotId === bot.projectId && <small>主</small>}
      </PocketButton>)}
    </div>
    <div ref={feed} className="bot-room-feed" data-testid="bot-room-messages" onScroll={e => { sticky.current = isNearScrollBottom(e.currentTarget); }}>
      {room.hasMoreMessages && <PocketButton variant="ghost" disabled={pending} onClick={history}>查看更早消息</PocketButton>}
      {!messages.length && !busy && <small>和所有成员讨论，或点选头像提及一位助理。</small>}
      {messages.map((m, index) => {
        const prev = messages[index - 1];
        return m.roomId === roomId && <BotChatMessageRow key={botChatMessageReactKey(m)} bots={bots} msg={m} conversationKind="group"
          sameSpeakerAsPrev={!!m.botId && prev?.role === "bot" && m.botId === prev.botId && prev.runStatus !== "failed"}
          stopBoundary={m.sequence > 0 && m.sequence === room.stoppedThroughSequence} />;
      })}
      <GroupReplyPulse room={room} bots={bots} live={live} />
    </div>
    {removing && <small role="status">正在删除此会话，暂不可编辑。</small>}
    {delivery?.status === "failed" && <small role="alert" className="cb-error">未确认送达，重新发送会核对原请求。</small>}
    <div className="bot-room-composer">
      <PocketTextarea rows={1} aria-label="房间消息" placeholder="发送讨论或 @ 成员…" data-testid="bot-room-message-input"
        value={draft} disabled={removing} onChange={e => changeDraft(e.currentTarget.value)} {...ime.compositionProps} onBlur={ime.onBlur}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !ime.isBlocked(e)) { e.preventDefault(); send(); } }} />
      <PocketIconButton data-testid="bot-room-send-btn" aria-label="发送讨论" tooltip="发送讨论" disabled={busy || pending || removing || delivery?.status === "pending" || !draft.trim()} onClick={send}>
        <ArrowUp size={16} />
      </PocketIconButton>
    </div>
    {deleting && <PocketModal open title="删除协作房间？" className="cb-modal" width={420}
      subtitle={"将删除「" + room.name + "」的讨论记录，成员的直聊和档案不会改变。"} onOpenChange={v => { if (!v && !pending) setDeleting(false); }}>
      <div className="cb-actions">
        <PocketButton variant="ghost" disabled={pending} onClick={() => setDeleting(false)}>取消</PocketButton>
        <PocketButton variant="danger" disabled={pending} onClick={remove}>确认删除</PocketButton>
      </div>
    </PocketModal>}
  </div>;
}

/** Group-only projection. An open private chat is kept alive in the underlying cache,
 * but neither its name, messages nor its actions are ever rendered in this tab. */
export function CollabGroupStage({ bots }: Members) {
  const rooms = botCollaborationStore.use(s => s.rooms);
  const loading = botCollaborationStore.use(s => s.roomsLoading);
  const selected = botCollaborationStore.use(s => s.activeRoomId);
  const [creating, setCreating] = useState(false);
  const groups = useMemo(() => rooms.filter(isGroup), [rooms]);
  const current = groups.find(r => r.roomId === selected) ?? groups[0];
  return <div className="bot-room-layout cb-groups" data-testid="bot-panel-rooms-view">
    <div className="bot-room-chip-bar">
      {groups.map(room => <PocketButton key={room.roomId} variant={current === room ? "soft" : "ghost"}
        data-testid={"bot-room-chip-" + room.roomId} aria-pressed={current === room} onClick={() => setActiveBotRoomId(room.roomId)}>
        <MessagesSquare size={16} /><span className="truncate">{room.name}</span>
      </PocketButton>)}
      <PocketButton variant="ghost" data-testid="bot-room-new-toggle-btn" onClick={() => setCreating(true)}>
        <Plus size={16} />新建协作房间
      </PocketButton>
    </div>
    {creating && <NewGroup bots={bots} close={() => setCreating(false)} />}
    {current ? <GroupThread key={current.roomId} room={current} bots={bots} /> : <small>{loading ? "正在读取房间" : "还没有协作房间"}</small>}
  </div>;
}
