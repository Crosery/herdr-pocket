import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, BookUser, ChevronDown, ChevronRight, ContactRound, MessageSquare, Plus, Trash2 } from "lucide-react";
import { botModelToChat, collabBotHeader, PROJECT_BOT_LIMITS, resolveBotLinkedSpaces, type AssistantImageUploadInput, type AssistantItem } from "@herdr-pocket/protocol";
import { assistantStore } from "../lib/assistant";
import {
  assistantHandoffStore,
} from "../lib/assistantHandoffMotion";
import {
  assistantStageNavStore,
  navigateAssistantStage,
  syncActiveAssistantStageId,
} from "../lib/assistantQuickRail";
import { getBotRoomLiveSyncEpoch } from "../lib/botRoomLiveSync";
import type { AssistantStageViewModel } from "../lib/assistantStageState";
import type { AssistantAttachment } from "../lib/assistantAttachments";
import {
  advanceCollabNavigation, botSideSurfaceStore, getCollabNavigationTarget, goBackBotSideSurface,
  bindBotDraftEditor, dispatchBotDraft, rememberBotLastDirectRoom, setBotDraftAttachments, setBotSideDraft, useBotDraftDelivery, type BotDraftDelivery,
} from "../lib/botLifecycle";
import {
  botCollaborationStore, botRoomLiveStore, EMPTY_BOT_ROOM_LIVE_REPLIES,
  loadBotRoomMessages, setActiveBotRoomId, startBotRoomMessageSync, subscribeOpenBotRoom, type BotRoomLiveReply, type BotRoomRecord,
} from "../lib/botCollaborationClient";
import { isMockServer } from "../lib/mock";
import { projectBotStore, listProjectItems } from "../lib/projectBotClient";
import { liveStore, settingsStore } from "../lib/store";
import { AssistantProjectProxyCard } from "./AssistantProjectProxyCard";
import {
  buildUniqueTopicMenuLabels, collabClient, collabDraftKey, DEFAULT_COLLAB_TOPIC_LABEL, recordFailedDirectDraft, retireBotTopics,
  type BotTopic, type CollabBotChanges, type CollabBotSettings, type CollabClient, type CollabBotHeader, type RoomExtras,
} from "./collabBotClient";
import { CollabBotConfigPanel } from "./CollabBotConfigPanel";
import { CollabBotDeleteModal } from "./CollabBotDeleteModal";
import { CollabBotRoster } from "./CollabBotRoster";
import { CollabBotLinkedSpaceChips } from "./CollabBotSpacePicker";
import { ConversationPortrait, type ConversationPresence } from "./ConversationPresence";
import { PocketActions, PocketArrival } from "./PocketMotion";
import { PocketButton, PocketIconButton, PocketInput, PocketModal, useToast } from "./PocketUI";
import { modelName } from "./CollabBotModelControls";
import { directReceipts, type DirectRecovery } from "../lib/directRoomRecovery";
import { useDirectRecovery } from "./DirectRoomRecovery";
import { followConversationPhone } from "../lib/phoneNavigation";

export type { DirectRecovery };

const phaseLabels = { thinking: "正在思考", reading_project: "正在核对项目进度", responding: "正在整理回复" } as const;

type Send = (text: string, images: AssistantImageUploadInput[]) => Promise<void>;

export interface DirectTurn {
  recoveries: ReadonlyMap<string, DirectRecovery>;
  setRetryPrefill: (next: ((text: string) => boolean) | null) => void;
  roomId: string; settings: CollabBotHeader; items: AssistantItem[]; busy: boolean; hasPreview: boolean; label: string | null; blockedCount: number;
  stage: AssistantStageViewModel; initialDraft: string; changeDraft: (text: string) => void;
  initialAttachments?: AssistantAttachment[];
  changeAttachments?: (items: AssistantAttachment[]) => void;
  bindEditor?: (clear: () => void) => () => void;
  stagePortrait?: (state: ConversationPresence) => ReactNode;
  header: (state: ConversationPresence) => ReactNode; startHero?: (state: ConversationPresence) => ReactNode; before: ReactNode; after: ReactNode;
  save: (patch: CollabBotChanges) => Promise<void>; send: Send; stop: () => Promise<void>;
}

/** Map only the unprivileged fields. A piece of response text is never an instruction,
 * a main-thread action, a proxy receipt, or a remotely supplied attachment URL. */
export function directTimeline(room: BotRoomRecord, extras: RoomExtras, live: readonly BotRoomLiveReply[]) {
  const receipts = directReceipts(room);
  const items = room.messages.filter(m => !m.localDraftFailure && m.roomId === room.roomId &&
    (m.role === "user" || !m.botId || m.botId === room.directBotId)).map((m): AssistantItem => ({
    id: m.messageId, ts: m.createdAt, role: m.role === "user" ? "user" : "assistant", via: "text",
    text: m.text, ...(receipts.has(m.messageId) && { error: true }),
    ...(m.role === "user" && { attachments: extras.get(m.messageId)?.attachments }),
    ...(m.role === "bot" && extras.get(m.messageId)?.step === "read_project_progress" && {
      traceSteps: [{ id: "read:" + m.messageId, title: "核对项目进度", kind: "project", status: "done" as const }],
    }),
  }));
  const reply = room.busy ? live.find(row =>
    row.roomId === room.roomId && row.botId === room.directBotId && row.sourceSequence > (room.stoppedThroughSequence ?? 0)
    && !room.messages.some(m => m.role !== "user" && m.runId === row.runId)) : undefined;
  // Only a public phase label can be a trace step; previews are rendered as plain text below.
  if (reply?.phase === "reading_project") items.push({ id: "preview:" + reply.runId, role: "assistant", streaming: true, via: "text",
    text: "", traceSteps: [{ id: reply.runId, title: phaseLabels[reply.phase], kind: "project", status: "running" }], ts: room.messages.at(-1)?.createdAt ?? room.updatedAt });
  return { items, reply, receipts };
}

function PendingNotes({ id }: { id: string }) {
  const entry = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === id));
  const pending = projectBotStore.use(s => s.itemsByProject[id]);
  const count = entry?.counts.needs_you ?? 0;
  useEffect(() => { if (count) void listProjectItems(id).catch(() => {}); }, [id, count]);
  if (!entry || !count) return null;
  const notes = pending?.filter(item => item.projectId === id && item.status === "needs_you");
  const fallback = entry.latestNeedsYouItem;
  const rows = notes?.length ? notes : fallback?.projectId === id && fallback.status === "needs_you" ? [fallback] : [];
  return rows.map(item => <AssistantProjectProxyCard key={item.itemId} item={item} bot={entry.bot} defaultCollapsed />);
}

function TopicCreator({ cancel, submit }: { cancel: () => void; submit: (name: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    try { await submit(name); }
    catch { setError("话题未能打开，请检查连接后重试。"); }
    finally { setSaving(false); }
  };
  return <PocketModal open title="新建话题" subtitle="单独保留对话记录，共用这位助理的模型与能力档案。"
    className="cb-modal" onOpenChange={open => { if (!open && !saving) cancel(); }} width={420}>
    <PocketInput aria-label="话题名称" value={name} maxLength={PROJECT_BOT_LIMITS.maxNameChars}
      onChange={e => setName(e.currentTarget.value)} placeholder="话题名称" />
    {error && <small className="cb-error" role="alert">{error}</small>}
    <div className="cb-actions">
      <PocketButton variant="ghost" disabled={saving} onClick={cancel}>取消</PocketButton>
      <PocketButton disabled={!name.trim() || saving} onClick={create}>创建话题</PocketButton>
    </div>
  </PocketModal>;
}

interface Nav { home: () => void; roster: () => void; stage?: boolean; profileOpen?: boolean; onToggleProfile?: () => void }

interface CachedDirectSnapshot {
  scopeKey: string;
  header: CollabBotHeader;
  topics: BotTopic[];
}

const directStageCache = new Map<string, CachedDirectSnapshot>();

function directCacheScope(botId: string): string {
  const s = settingsStore.get();
  return `${s.server ?? ""}|${s.deviceId ?? ""}|${getBotRoomLiveSyncEpoch()}|${botId}`;
}

function readInitialDirectRoomId(botId: string, requestedRoom?: string): string {
  const rooms = botCollaborationStore.get().rooms;
  if (requestedRoom && rooms.some((r) => r.roomId === requestedRoom && r.directBotId === botId)) {
    return requestedRoom;
  }
  const existing = rooms.find((r) => r.kind === "direct" && r.directBotId === botId);
  return existing?.roomId ?? "";
}

function readInitialDirectHeader(botId: string): CollabBotHeader | undefined {
  const scopeKey = directCacheScope(botId);
  const cached = directStageCache.get(botId);
  if (cached && cached.scopeKey === scopeKey) return cached.header;
  const entry = projectBotStore.get().overview?.projects.find((p) => p.bot.projectId === botId);
  if (!entry) return undefined;
  const { bot } = entry;
  const chatModel = botModelToChat(bot);
  return {
    bot: {
      projectId: bot.projectId,
      name: bot.name,
      specialty: bot.specialty,
      avatarId: bot.avatarId,
      skills: bot.skills,
      dailyTurnLimit: bot.dailyTurnLimit,
      allowedTools: bot.allowedTools,
      ...chatModel,
    },
    chatModel,
    profile: { revision: "" },
  };
}

function readInitialDirectTopics(botId: string): BotTopic[] {
  const scopeKey = directCacheScope(botId);
  const cached = directStageCache.get(botId);
  if (cached && cached.scopeKey === scopeKey) return cached.topics;
  return botCollaborationStore
    .get()
    .rooms.filter((r) => r.kind === "direct" && r.directBotId === botId)
    .map((r) => ({ roomId: r.roomId, topicName: r.topicName, busy: r.busy, updatedAt: r.updatedAt }));
}

function DirectStagePortrait({ settings, presence, configure, profileOpen = false, onToggleProfile }: {
  settings: CollabBotHeader; presence: ConversationPresence; configure: () => void;
  profileOpen?: boolean; onToggleProfile?: () => void;
}) {
  const { bot } = settings;
  const subject = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === bot.projectId)?.bot);
  const portraitBot = bot.avatarId ? bot : subject ?? bot;
  const detail = bot.specialty?.trim() || "协作助理";
  const stageMeta = `${detail} · ${modelName(settings.chatModel)}`;
  return (
    <div className="asst-avatar-stage is-stage asst-collab-stage-head" data-testid="collab-unified-stage-head">
      <button
        type="button"
        className="asst-dot-mascot-anchor asst-collab-stage-anchor"
        data-testid="assistant-stage-profile"
        aria-expanded={onToggleProfile ? profileOpen : undefined}
        aria-controls={onToggleProfile ? "assistant-profile" : undefined}
        aria-label={onToggleProfile ? `${profileOpen ? "收起" : "展开"}${bot.name}的资料` : `${bot.name}的能力档案`}
        title={onToggleProfile ? `${profileOpen ? "收起" : "展开"}右侧资料卡` : `编辑${bot.name}的能力档案`}
        onClick={() => {
          if (onToggleProfile) onToggleProfile();
          else configure();
        }}
      >
        <span className="asst-collab-stage-portrait">
          <ConversationPortrait bot={portraitBot} state={presence} size={58} />
        </span>
        <span className="asst-stage-caption cb-title">
          <strong className="truncate" title={bot.name}>{bot.name}</strong>
          {onToggleProfile ? <ChevronRight size={14} aria-hidden="true" /> : null}
        </span>
      </button>
      <span className="asst-collab-stage-meta" title={stageMeta}>{stageMeta}</span>
    </div>
  );
}

function DirectHeader({ settings, presence, home, roster, configure, remove, topics, roomId, choose, create, isStartLayout = false, stage = false }: Nav & {
  settings: CollabBotHeader; presence: ConversationPresence; configure: () => void; remove: () => void;
  topics: BotTopic[]; roomId: string; choose: (id: string) => void; create: () => void;
  isStartLayout?: boolean;
}) {
  const { bot } = settings;
  const subject = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === bot.projectId)?.bot);
  const portraitBot = bot.avatarId ? bot : subject ?? bot;
  const linkedSpaces = useMemo(
    () => resolveBotLinkedSpaces(bot.linkedSpaces !== undefined ? bot : subject ?? bot),
    [bot, subject],
  );
  const labeledTopics = useMemo(() => buildUniqueTopicMenuLabels(topics), [topics]);
  const activeTopic = labeledTopics.find(t => t.roomId === roomId);
  const name = activeTopic?.displayLabel || DEFAULT_COLLAB_TOPIC_LABEL;
  const detail = bot.specialty?.trim() || "协作助理";
  const showUnifiedToolbar = stage && !isStartLayout;

  const controls = (
    <>
      <PocketIconButton aria-label="返回主助理" tooltip="返回主助理" onClick={home}><ArrowLeft size={16} /></PocketIconButton>
      <PocketActions title="选择话题" trigger={
        <PocketButton variant="ghost" className="cb-topic" aria-label={"选择话题，当前" + name}>
          <MessageSquare size={15} /><span>{name}</span><ChevronDown size={12} />
        </PocketButton>
      } choices={[
        ...labeledTopics.map(t => ({
          id: t.roomId,
          label: t.displayLabel,
          active: t.roomId === roomId,
          ...(t.busy ? { badge: "处理中" } : t.needsAttention ? { badge: "待重试" } : {}),
          icon: <MessageSquare size={16} />,
          select: () => choose(t.roomId),
        })),
        { id: "new", label: "新建话题", icon: <Plus size={16} />, select: create },
      ]} />
      <PocketButton className="cb-context-tool" variant="ghost" aria-label="助理列表" title="助理列表" onClick={roster}>
        <BookUser size={16} /><span>名单</span>
      </PocketButton>
      <PocketButton className="cb-context-tool" variant="ghost" aria-label="编辑能力档案" title={`编辑${bot.name}的能力档案`} onClick={configure}>
        <ContactRound size={16} /><span>档案</span>
      </PocketButton>
      <PocketButton className="cb-context-tool cb-context-danger" variant="ghost" data-testid="collab-direct-delete-btn" aria-label={`删除${bot.name}`} title={`删除${bot.name}`} onClick={remove}>
        <Trash2 size={16} /><span>删除</span>
      </PocketButton>
    </>
  );

  if (showUnifiedToolbar) {
    return (
      <>
        {linkedSpaces.length > 0 ? <CollabBotLinkedSpaceChips spaces={linkedSpaces} botName={bot.name} centered /> : null}
        <div className="cb-header is-unified-stage" data-testid="collab-unified-stage-toolbar">{controls}</div>
      </>
    );
  }

  return <>
    <PocketArrival className={`cb-header${isStartLayout ? " is-start" : ""}`}>
      <PocketIconButton aria-label="返回主助理" tooltip="返回主助理" onClick={home}><ArrowLeft size={18} /></PocketIconButton>
      {isStartLayout ? <span className="cb-header-spacer" aria-hidden="true" /> : <>
        <ConversationPortrait bot={portraitBot} state={presence} />
        <div className="cb-title"><strong title={bot.name}>{bot.name}</strong>
          <small title={detail}>{detail}</small>
        </div>
      </>}
      <PocketActions title="选择话题" trigger={
        <PocketButton variant="ghost" className="cb-topic" aria-label={"选择话题，当前" + name}>
          <MessageSquare size={16} /><span>{name}</span><ChevronDown size={12} />
        </PocketButton>
      } choices={[
        ...labeledTopics.map(t => ({
          id: t.roomId,
          label: t.displayLabel,
          active: t.roomId === roomId,
          ...(t.busy ? { badge: "处理中" } : t.needsAttention ? { badge: "待重试" } : {}),
          icon: <MessageSquare size={16} />,
          select: () => choose(t.roomId),
        })),
        { id: "new", label: "新建话题", icon: <Plus size={16} />, select: create },
      ]} />
      <PocketButton className="cb-context-tool" variant="ghost" aria-label="助理列表" title="助理列表" onClick={roster}>
        <BookUser size={17} /><span>名单</span>
      </PocketButton>
      <PocketButton className="cb-context-tool" variant="ghost" aria-label="编辑能力档案" title={`编辑${bot.name}的能力档案`} onClick={configure}>
        <ContactRound size={17} /><span>档案</span>
      </PocketButton>
      <PocketButton className="cb-context-tool cb-context-danger" variant="ghost" data-testid="collab-direct-delete-btn" aria-label={`删除${bot.name}`} title={`删除${bot.name}`} onClick={remove}>
        <Trash2 size={17} /><span>删除</span>
      </PocketButton>
    </PocketArrival>
    {!isStartLayout && linkedSpaces.length > 0 ? (
      <div className="cb-header-spaces-row">
        <CollabBotLinkedSpaceChips spaces={linkedSpaces} botName={bot.name} />
      </div>
    ) : null}
  </>;
}

export function RoomConversation({ client, room, settings, setSettings, topics, choose, configure, remove, create, home, roster, stage, profileOpen, onToggleProfile, render }: Nav & {
  client: CollabClient; room: BotRoomRecord; settings: CollabBotHeader; setSettings: (v: CollabBotSettings) => void;
  topics: BotTopic[]; choose: (roomId: string) => void; configure: () => void; remove: () => void; create: () => void;
  render: (direct: DirectTurn) => ReactNode;
}) {
  const { roomId } = room;
  const toast = useToast();
  const [paging, setPaging] = useState(false);
  const busy = !!room.busy;
  const extras = useMemo(() => client.extras(room), [client, room]);
  const replies = botRoomLiveStore.use(s => s.byRoom[roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES);
  const { items, reply, receipts } = useMemo(() => directTimeline(room, extras, replies), [room, extras, replies]);
  const link = liveStore.use(s => s.link);
  const mock = settingsStore.use(s => isMockServer(s.server));
  const enabled = settings.chatModel.enabled;
  const blockedCount = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === client.id)?.counts.needs_you ?? 0);
  const online = mock || link === "online";
  const { recoveries, dialog, pending, setRetryPrefill } = useDirectRecovery({
    roomId, receipts, client, settings, setSettings, enabled, online, busy,
  });
  const draftKey = collabDraftKey(client.id, roomId);
  const initialDraft = useRef(botSideSurfaceStore.get().draftByKey[draftKey] ?? "").current;
  const initialAttachments = useRef(botSideSurfaceStore.get().draftAttachmentsByKey[draftKey] ?? []).current;
  const delivery = useBotDraftDelivery(draftKey);
  const outbox = botSideSurfaceStore.use(s => s.deliveriesByKey[draftKey]);
  const failed = outbox?.filter(d => d.status === "failed" && !room.messages.some(m =>
    !m.localDraftFailure && m.role === "user" && m.requestId === d.requestId));
  useEffect(() => subscribeOpenBotRoom(roomId), [roomId]);
  useEffect(() => { if (busy && !mock) return startBotRoomMessageSync(roomId); }, [roomId, busy, mock]);
  const history = async () => {
    const beforeSequence = room.nextBeforeSequence ?? room.messages[0]?.sequence;
    if (!beforeSequence || paging) return;
    setPaging(true);
    try {
      await loadBotRoomMessages(roomId, { beforeSequence });
    } catch { toast("暂时无法读取更早的消息", true); }
    finally { setPaging(false); }
  };
  const send = async (text: string, images: AssistantImageUploadInput[], retry?: BotDraftDelivery) => {
    if (!enabled || busy || pending || !online || !client.current()) throw new Error("暂时无法发送，草稿已保留");
    await dispatchBotDraft(draftKey, { roomId, text: text || "请查看图片", images }, async attempt => {
      try {
        await client.send(roomId, attempt.text, attempt.images, attempt.requestId);
      } catch (err) {
        if (client.current() && botSideSurfaceStore.get().deliveriesByKey[draftKey]?.includes(attempt)) {
          if (botSideSurfaceStore.get().draftVersionByKey[draftKey] !== attempt.version) recordFailedDirectDraft(client.id, attempt);
          void loadBotRoomMessages(roomId).catch(() => {});
        }
        throw err;
      }
    }, retry);
  };
  const statusLine = !enabled ? "已停用，可在能力档案中重新启用" : !online ? "连接中，草稿已保留" : null;
  const hasPreview = reply?.phase === "responding" && Boolean(reply.text?.trim());
  const isStartLayout = !items.length && !blockedCount && !busy && enabled && online;
  const subjectBot = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === settings.bot.projectId)?.bot);
  const portraitBot = settings.bot.avatarId ? settings.bot : subjectBot ?? settings.bot;
  const heroLinkedSpaces = useMemo(
    () => resolveBotLinkedSpaces(settings.bot.linkedSpaces !== undefined ? settings.bot : subjectBot ?? settings.bot),
    [settings.bot, subjectBot],
  );
  const heroDetail = (settings.bot.specialty || "协作助理") + " · " + modelName(settings.chatModel);
  return render({
    roomId, settings, items, busy, hasPreview, blockedCount, recoveries, setRetryPrefill, label: reply ? phaseLabels[reply.phase] : busy ? "正在思考" : null,
    stage: { kind: items.length || blockedCount ? "active_thread" : "ready_empty",
      isStartLayout,
      canRetryLoad: false, canSend: enabled && online && !busy && !pending && delivery?.status !== "pending", statusLine, hasVisibleMessages: !!items.length || !!blockedCount },
    initialAttachments, bindEditor: clear => bindBotDraftEditor(draftKey, clear),
    changeAttachments: list => { if (client.current()) setBotDraftAttachments(draftKey, list); },
    initialDraft, changeDraft: text => {
      if (client.current() && botSideSurfaceStore.get().draftByKey[draftKey] !== text) setBotSideDraft(draftKey, text);
    },
    send, save: async patch => setSettings(await client.save(patch)),
    stop: async () => { try { await client.stop(roomId, room); } catch { toast("未能停止这轮回复，请再试一次", true); } },
    stagePortrait: stage && !isStartLayout ? state => <DirectStagePortrait {...{ settings, configure, profileOpen, onToggleProfile }} presence={state} /> : undefined,
    header: state => <DirectHeader {...{ home, roster, configure, remove, create, choose, topics, roomId, settings, isStartLayout, stage, profileOpen, onToggleProfile }} presence={state} />,
    startHero: state => isStartLayout ? <PocketArrival className="cb-intro is-hero">
      <button type="button" className="cb-hero-avatar-btn" data-testid="collab-hero-avatar-btn"
        aria-label={`编辑${settings.bot.name}的能力档案`} title="查看或编辑能力档案" onClick={configure}>
        <ConversationPortrait bot={portraitBot} state={state} size={68} />
      </button>
      <h1 className="cb-hero-title">{settings.bot.name}</h1>
      <p className="cb-hero-meta" title={heroDetail}>{heroDetail}</p>
      {heroLinkedSpaces.length > 0 ? <CollabBotLinkedSpaceChips spaces={heroLinkedSpaces} botName={settings.bot.name} centered /> : null}
      <p className="cb-hero-sub">说说想做的事，或把文件、图片拖到这里。</p>
    </PocketArrival> : null,
    before: <>
      {room.hasMoreMessages && <PocketButton className="cb-action" variant="ghost" disabled={paging} onClick={history}>查看更早消息</PocketButton>}
    </>,
    after: <>
      {failed?.map(d => <div key={d.requestId} role="alert" className="cb-line" data-testid="direct-draft-failed">
        <small className="truncate">未确认送达 · {d.text}{d.images.length > 0 ? ` · ${d.images.length} 张图片` : ""}</small>
        <PocketButton size="sm" variant="ghost" disabled={!online || busy || pending || !enabled}
          onClick={() => void send(d.text, d.images, d).catch(() => toast("未确认送达，已保留原稿。", true))}>重试原稿</PocketButton>
      </div>)}
      {hasPreview && reply?.text && <div className="bubble-row assistant is-live-turn">
        <div className="bubble assistant cb-preview">{reply.text}{reply.truncated ? "…" : null}</div>
      </div>}
      <PendingNotes id={client.id} />
      {dialog}
      {statusLine && <div className="cb-status" role="status">{statusLine}</div>}
    </>,
  });
}

/** The stage owns navigation, subscriptions and authorization. It intentionally does not
 * implement a second message renderer, textarea, paste handler, or file viewer. */
export function CollabBotDirectStage({ client, requestedRoom, home, roster, stage, profileOpen, onToggleProfile, render }: Nav & {
  client: CollabClient; requestedRoom?: string; render: (direct: DirectTurn) => ReactNode;
}) {
  const [roomId, setRoomId] = useState(() => readInitialDirectRoomId(client.id, requestedRoom));
  const [settings, setSettings] = useState<CollabBotHeader | undefined>(() => readInitialDirectHeader(client.id));
  const [topics, setTopics] = useState<BotTopic[]>(() => readInitialDirectTopics(client.id));
  const [dialog, setDialog] = useState<"config" | "topic" | "delete">();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const configReqSeq = assistantStageNavStore.use(s => s.configRequestSeq);
  const configReqBotId = assistantStageNavStore.use(s => s.configRequestBotId);
  const handledConfigSeq = useRef(configReqSeq);
  useEffect(() => {
    if (configReqSeq <= handledConfigSeq.current) return;
    handledConfigSeq.current = configReqSeq;
    if (configReqBotId === client.id) setDialog("config");
  }, [configReqSeq, configReqBotId, client.id]);
  const seq = useRef(0);
  const navigation = useRef(0);
  const lastOpen = useRef("");
  const toast = useToast();
  const room = botCollaborationStore.use(s => s.rooms.find(r => r.roomId === roomId && r.directBotId === client.id));
  const updated = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === client.id)?.bot.updatedAt);
  const created = projectBotStore.use(s => s.overview ? s.overview.projects.find(p => p.bot.projectId === client.id)?.bot.createdAt ?? null : undefined);
  const known = useRef(created);
  useLayoutEffect(() => {
    if (!client.current()) { home(); return; }
    if (created === undefined) return;
    if (known.current != null && known.current !== created) {
      ++seq.current;
      ++navigation.current;
      retireBotTopics(client.id);
      home();
    } else known.current = created;
  }, [created, client, home]);
  const refresh = useCallback(async () => {
    const stamp = ++seq.current;
    const { header, topics: list } = await client.topics();
    if (stamp !== seq.current || !client.current()) return;
    directStageCache.set(client.id, { scopeKey: directCacheScope(client.id), header, topics: list });
    setSettings(header);
    setTopics(list);
  }, [client]);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void client.open(requestedRoom ? { roomId: requestedRoom } : undefined).then(async next => {
      if (!active) return;
      await refresh();
      if (active) setRoomId(next.roomId);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; ++seq.current; ++navigation.current; };
  }, [client, attempt, refresh, requestedRoom]);
  useEffect(() => {
    if (!room?.roomId || !client.current()) return;
    const sync = () => { void refresh().catch(() => { if (!client.current()) home(); }); };
    if (lastOpen.current !== roomId) lastOpen.current = roomId;
    else sync();
    window.addEventListener("focus", sync);
    return () => window.removeEventListener("focus", sync);
  }, [refresh, client, updated, room?.roomId, room?.runRevision, room?.name, roomId, home]);
  const choose = async (id: string) => {
    const stamp = ++navigation.current;
    if (id === roomId) {
      advanceCollabNavigation({ kind: "direct", roomId: id, botId: client.id });
      rememberBotLastDirectRoom(client.id, id);
      setActiveBotRoomId(id);
      return;
    }
    try {
      const selected = await client.choose(id);
      const navTarget = getCollabNavigationTarget();
      if (stamp === navigation.current && (!navTarget || (navTarget.kind === "direct" && navTarget.roomId === selected.roomId))) {
        setRoomId(selected.roomId);
      }
    } catch {
      if (stamp === navigation.current) toast("无法切换话题，请刷新后再试", true);
    }
  };
  const apply = (next: CollabBotSettings) => {
    ++seq.current;
    const header = collabBotHeader(next);
    directStageCache.set(client.id, { scopeKey: directCacheScope(client.id), header, topics });
    setSettings(header);
  };
  const close = () => setDialog(undefined);
  if (failed || !settings || !room) return <div className="cb-loading">
    <span role="status">{failed || (roomId && !room) ? "暂时无法打开直聊，请检查连接与助理状态。" : "正在打开直聊"}</span>
    <div className="cb-line"><PocketButton variant="ghost" onClick={home}>返回主助理</PocketButton>
      <PocketButton variant="ghost" onClick={roster}>助理列表</PocketButton>
      {(failed || roomId) && <PocketButton onClick={() => retry(n => n + 1)}>重新打开</PocketButton>}
    </div>
  </div>;
  return <>
    <RoomConversation {...{ client, room, settings, topics, home, roster, stage, profileOpen, onToggleProfile, render, choose }} key={roomId}
      create={() => setDialog("topic")} configure={() => setDialog("config")} remove={() => setDialog("delete")} setSettings={apply} />
    {dialog === "config" && <CollabBotConfigPanel botId={client.id} onClose={close} onSaved={apply} onRemoved={home} />}
    {dialog === "delete" && <CollabBotDeleteModal botId={client.id} botName={settings.bot.name} onClose={close} onDeleted={home} />}
    {dialog === "topic" && <TopicCreator cancel={close} submit={async name => {
      const stamp = ++navigation.current;
      const next = await client.newTopic(name);
      if (stamp !== navigation.current) return;
      setTopics(prev => [...prev, { roomId: next.roomId, topicName: name.trim(), isDefault: false, busy: false, needsAttention: false }]);
      setRoomId(next.roomId);
      close();
    }} />}
  </>;
}

export function CollabConversationRouter({ stage, profileOpen, toggle, render }: {
  stage?: boolean; profileOpen?: boolean; toggle?: () => void;
  render: (args: { parked?: boolean; direct?: DirectTurn; openRoster: () => void }) => ReactNode;
}) {
  const [client, select] = useState<CollabClient>();
  const [requestedRoom, setRequestedRoom] = useState<string>();
  const [listMode, setListMode] = useState<false | "roster" | "create">(false);
  const server = settingsStore.use(s => s.server);
  const reset = assistantStore.use(s => s.resetSeq);
  const handoff = assistantHandoffStore.use(s => s);
  const presentedId = handoff.presentedId;
  const presentedTopicId = handoff.presentedTopicRoomId;
  const createReqSeq = assistantStageNavStore.use(s => s.createRequestSeq);
  const handledCreateSeq = useRef(createReqSeq);
  const pane = botSideSurfaceStore.use(s => stage && s.tab === "bot" && s.botSubTab === "chat" ? s.botId : null);

  const open = useCallback((id: string, topicId?: string) => {
    setListMode(false);
    setRequestedRoom(topicId);
    select(collabClient(id));
    if (stage) syncActiveAssistantStageId(id, topicId ?? null);
  }, [stage]);

  const home = useCallback(() => {
    setListMode(false);
    if (stage) {
      navigateAssistantStage("main");
      return;
    }
    select(undefined);
    setRequestedRoom(undefined);
  }, [stage]);

  const roster = useCallback(() => setListMode("roster"), []);

  useEffect(() => {
    if (!stage || createReqSeq <= handledCreateSeq.current) return;
    handledCreateSeq.current = createReqSeq;
    setListMode("create");
  }, [stage, createReqSeq]);

  useLayoutEffect(() => {
    if (!client || client.current()) followConversationPhone(client?.id ?? "main");
  }, [client, server, reset]);

  // Read-only pre-warm of incoming specialist header/topics during the 120ms exiting phase
  // (zero side effects on activeRoomId or navigation epoch if rapid-click interrupts).
  useEffect(() => {
    if (!stage || handoff.phase !== "exiting" || handoff.toId === "main") return;
    const targetId = handoff.toId;
    const pre = collabClient(targetId);
    if (!pre.current()) return;
    void pre.topics().then(({ header, topics: list }) => {
      if (pre.current()) {
        directStageCache.set(targetId, { scopeKey: directCacheScope(targetId), header, topics: list });
      }
    }).catch(() => {});
  }, [stage, handoff.phase, handoff.toId]);

  // Synchronize presented stage conversation with staged handoff controller.
  useLayoutEffect(() => {
    if (!stage) return;
    if (presentedId === "main") {
      if (client) {
        select(undefined);
        setRequestedRoom(undefined);
      }
      return;
    }
    const nextTopic = presentedTopicId ?? undefined;
    if (client?.id !== presentedId || requestedRoom !== nextTopic) {
      setListMode(false);
      setRequestedRoom(nextTopic);
      select(collabClient(presentedId));
    }
  }, [stage, presentedId, presentedTopicId, client, requestedRoom]);

  useLayoutEffect(() => {
    if (pane && botSideSurfaceStore.get().tab === "bot") {
      // Consume the existing roster intent before any side conversation paints, while keeping
      // the right Dot card open in sync with the selected specialist assistant.
      goBackBotSideSurface();
      open(pane);
    }
  }, [open, pane]);

  useLayoutEffect(() => { if (client && !client.current()) home(); }, [server, reset, client, home]);

  return <>
    {render({ parked: !!client, openRoster: roster })}
    {client && <CollabBotDirectStage key={client.id + ":" + (requestedRoom ?? "")} {...{ client, home, roster, requestedRoom, stage, profileOpen, onToggleProfile: toggle }}
      render={direct => render({ direct, openRoster: roster })} />}
    {listMode && <CollabBotRoster create={listMode === "create"} close={() => setListMode(false)} enter={open} />}
  </>;
}
