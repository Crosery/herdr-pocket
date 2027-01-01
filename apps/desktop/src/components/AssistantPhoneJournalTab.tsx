/**
 * Companion Phone OS "动态" Tab — rebuilt with 3-gate purified `PhoneFeedCardV2` card stream:
 * - Zero raw `{"tool_calls":...` JSON, zero raw harness/process strings.
 * - Time-grouped sticky sections (`今天` / `昨天` / `更早`) with actor avatars & semantic chips.
 * - Horizontal filter pills (`全部` / `需处理` / `进展` / `伙伴` / `订阅` / `我的`).
 * - Merges decrypted partner events, work alerts/progress, calendar briefings, and subscriptions.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  ListPlus,
  RefreshCw,
  Rss,
} from "lucide-react";
import {
  filterPhoneFeedCards,
  groupPhoneFeedByTime,
  projectPartnerEventToFeedCard,
  projectSubscriptionToFeedCard,
  projectWorkEntryToFeedCard,
  stripRawToolCallJson,
  type PhoneFeedCardV2,
  type PhoneFeedFilterId,
} from "@herdr-pocket/protocol";
import {
  activityOwner,
  isWorkEntryImported,
  phoneAgentAvailable,
  workActivity,
  workEntryTaskRef,
  type ActivityContext,
  type PhoneWorkTarget,
  type Visit,
  type WorkEntry,
} from "../../../../packages/protocol/src/public/phone-activity.ts";
import { ackAssistantIncident, assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { assistantSourcesStore, refreshAssistantSource } from "../lib/assistantSourcesStore";
import { classifyLinkUrl, openChatOrDocUrl } from "../lib/inAppLinkRouter";
import { briefKey } from "../lib/phoneInbox";
import { openPartnerPage, openPhone } from "../lib/phoneNavigation";
import { agentSpace, liveStore, settingsStore } from "../lib/store";
import {
  createTaskCardDurable,
  formatDateKey,
  importUpstreamItemToBoard,
  taskBoardStore,
  type UpstreamFeed,
} from "../lib/taskBoardStore";
import { resolveTeaAvatarSrc, teaHouseStore } from "../lib/teaHouse";
import { canUseChatUi } from "../shell/agentInfo";
import { openAgentTab, setSelectedSpace, setWorkbenchMode } from "../shell/shellStore";
import { PhoneFeedCard } from "./PhoneFeedCard";
import { PocketButton, PocketIconButton } from "./PocketUI";
import "../styles/phone-sources.css";
import "../styles/phone-feed-cards.css";

type Source = { id: string; name: string; enabled: boolean; linkedFeedId?: string; lastError?: string };

/** A source can be disabled while cached entries remain on the device. Do
 * not promote those entries or manufacture dates for untimed items. */
export function journalFeed(sources: readonly Source[], feeds: readonly UpstreamFeed[]) {
  const linked = new Map(feeds.filter((feed) => feed.enabled).map((feed) => [feed.id, feed]));
  const channels = sources
    .filter((s) => s.enabled)
    .map((source) => ({
      source,
      items: source.linkedFeedId
        ? (linked.get(source.linkedFeedId)?.items ?? []).filter(
            (item) => item.feedId === source.linkedFeedId,
          )
        : [],
    }));
  const news = channels
    .flatMap(({ source, items }) => items.map((item) => ({ source, item })))
    .sort((a, b) => (b.item.publishedAt ?? 0) - (a.item.publishedAt ?? 0));
  return { channels, news };
}

export function usePhoneBriefs(assistantId: string): ReturnType<typeof journalFeed>["news"] {
  const sources = assistantSourcesStore.use((s) => (assistantId === "main" ? s.sources : null));
  const feeds = taskBoardStore.use((s) => (assistantId === "main" ? s.feeds : null));
  return useMemo(() => (sources && feeds ? journalFeed(sources, feeds).news : []), [sources, feeds]);
}

export function PhoneBriefDetail({
  brief,
  onBack,
}: {
  brief: ReturnType<typeof journalFeed>["news"][number];
  onBack: () => void;
}) {
  const assistantId = assistantPhoneStore.use((s) => s.activeAssistantId);
  const key = briefKey(brief);
  const current = usePhoneBriefs(assistantId).find((entry) => briefKey(entry) === key);
  const item = current?.item;
  const cleanSummary = item?.summary ? stripRawToolCallJson(item.summary).text : "";
  return (
    <section className="ap-page rd-panel phone-brief" data-testid="phone-brief-detail">
      <div className="ap-page-head">
        <PocketIconButton size="sm" aria-label="返回消息" data-testid="phone-brief-back" onClick={onBack}>
          <ArrowLeft size={16} />
        </PocketIconButton>
        <strong className="truncate">{current?.source.name || "消息订阅"}</strong>
      </div>
      <div className="ap-page-scroll">
        {item ? (
          <article className="phone-brief-copy">
            <h3>{item.title}</h3>
            {item.publishedAt != null && Number.isFinite(item.publishedAt) && (
              <time>{new Date(item.publishedAt).toLocaleString()}</time>
            )}
            {cleanSummary && <p>{cleanSummary}</p>}
          </article>
        ) : (
          <p className="ap-note">这条订阅已不可用</p>
        )}
      </div>
    </section>
  );
}

export type PhoneJournalFilter = PhoneFeedFilterId;

interface SavedJournalPosition {
  filter: PhoneJournalFilter;
  scrollTop: number;
  lastSelectedId: string | null;
}

const journalPositions = new Map<string, SavedJournalPosition>();
let lastJournalViewerScope: string | null = null;

function syncJournalViewerScope(server: string | null | undefined, deviceId: string | null | undefined) {
  const viewer = JSON.stringify([server ?? "", deviceId ?? ""]);
  if (lastJournalViewerScope !== viewer) {
    journalPositions.clear();
    lastJournalViewerScope = viewer;
  }
}

export function resetPhoneJournalPositionsForTest() {
  journalPositions.clear();
  lastJournalViewerScope = null;
}

export function safeJournalOriginalUrl(raw?: string): URL | null {
  const link = classifyLinkUrl(raw ?? "");
  if (link.kind !== "http" || !/^https?:\/\/[^/\\\s]/i.test(link.url)) return null;
  try {
    const url = new URL(link.url);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

const FEED_FILTERS: ReadonlyArray<readonly [PhoneFeedFilterId, string]> = [
  ["all", "全部"],
  ["alerts", "需处理"],
  ["progress", "进展"],
  ["partners", "伙伴"],
  ["subscriptions", "订阅"],
  ["mine", "我的"],
];

const FEED_EMPTY: Record<PhoneFeedFilterId, string> = {
  all: "还没有新的动态",
  alerts: "暂无需要你处理的事项",
  progress: "暂无工作进展或简报",
  partners: "暂无伙伴加密动态",
  subscriptions: "暂无订阅更新",
  mine: "还没有操作记录",
};

export interface AssistantPhoneJournalTabProps {
  assistantId?: string;
  assistantName?: string;
  assistantGeneration?: string | number;
  assistantAvatarSrc?: string;
  visits?: readonly Visit[];
  onOpenSources?: () => void;
  onOpenAgent?: (target: PhoneWorkTarget) => boolean | void;
  onOpenUrl?: (href: string, title: string) => void;
}

export function AssistantPhoneJournalTab({
  assistantId: assistantIdProp,
  assistantName: assistantNameProp,
  assistantGeneration,
  assistantAvatarSrc,
  visits,
  onOpenSources,
  onOpenAgent,
  onOpenUrl,
}: AssistantPhoneJournalTabProps = {}) {
  const storeAssistantId = assistantPhoneStore.use((s) => s.activeAssistantId);
  const storeAssistant = assistantPhoneStore.use((s) =>
    s.assistants.find((a) => a.id === (assistantIdProp ?? s.activeAssistantId)),
  );
  const assistantId = assistantIdProp ?? storeAssistantId;
  const assistantName = assistantNameProp ?? storeAssistant?.name ?? "小羊";
  const avatarSrc = assistantAvatarSrc ?? storeAssistant?.avatarSrc;
  const isMain = assistantId === "main";

  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const link = liveStore.use((s) => s.link);
  const hasSnapshot = liveStore.use((s) => s.hasSnapshot);
  const devices = liveStore.use((s) => s.devices);
  const agents = liveStore.use((s) => s.agents);
  const self = deviceId ? (devices[deviceId] ?? null) : null;
  const items = assistantStore.use((s) => (isMain ? s.items : []));
  const sources = assistantSourcesStore.use((s) => (isMain ? s.sources : []));
  const feeds = taskBoardStore.use((s) => (isMain ? s.feeds : []));
  const tasks = taskBoardStore.use((s) => (isMain ? s.tasks : []));
  const teaEnabled = useTeaHouseEnabled();
  const tea = teaHouseStore.use((s) => s);

  syncJournalViewerScope(server, deviceId);
  const scopeKey = JSON.stringify([server ?? "", deviceId ?? "", assistantId, assistantGeneration ?? ""]);
  const initialPos = journalPositions.get(scopeKey);

  const [filter, setFilter] = useState<PhoneJournalFilter>(initialPos?.filter ?? "all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [retryingSourceId, setRetryingSourceId] = useState<string | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const scopeRef = useRef(scopeKey);

  useLayoutEffect(() => {
    if (scopeRef.current !== scopeKey) {
      scopeRef.current = scopeKey;
      const saved = journalPositions.get(scopeKey);
      setFilter(saved?.filter ?? "all");
      setSelectedId(null);
      setFeedback(null);
    }
  }, [scopeKey]);

  const context = useMemo<ActivityContext>(
    () => ({ server, deviceId, self, link, hasSnapshot, devices, agents }),
    [server, deviceId, self, link, hasSnapshot, devices, agents],
  );
  const owner = isMain ? activityOwner(context) : null;

  const cards = useMemo<PhoneFeedCardV2[]>(() => {
    if (!isMain) return [];
    const byId = new Map<string, PhoneFeedCardV2>();
    const addCard = (card: PhoneFeedCardV2) => {
      const prev = byId.get(card.id);
      if (!prev || (prev.at ?? 0) <= (card.at ?? 0)) byId.set(card.id, card);
    };

    if (owner) {
      workActivity({ context, assistantName, items, visits }, (row: WorkEntry) => {
        addCard(projectWorkEntryToFeedCard(row, assistantName, avatarSrc));
      });
    }

    // Fuse locally decrypted partner events (zero server plaintext visibility)
    if (teaEnabled && tea.ready && !tea.vaultLocked) {
      for (const room of tea.rooms) {
        const lastMsg = tea.messagesByRoom[room.id]?.at(-1);
        if (!lastMsg || !lastMsg.verified || lastMsg.decryptError) continue;
        addCard(
          projectPartnerEventToFeedCard({
            id: `${room.id}:${lastMsg.msgId}`,
            roomId: room.id,
            peerName: lastMsg.senderDisplayName || room.title,
            avatarSrc: resolveTeaAvatarSrc(lastMsg.senderAvatarId),
            title: room.title,
            summary: lastMsg.text,
            at: lastMsg.createdAt,
            isGroup: room.kind === "group",
          }),
        );
      }
    }

    const { news } = journalFeed(sources, feeds);
    for (const brief of news) {
      const key = "brief:" + briefKey(brief);
      addCard(
        projectSubscriptionToFeedCard({
          id: key,
          feedId: brief.item.feedId,
          itemId: brief.item.id,
          sourceName: brief.source.name,
          title: brief.item.title,
          summary: brief.item.summary,
          url: brief.item.url,
          publishedAt: brief.item.publishedAt,
          importedTaskId: brief.item.importedTaskId,
        }),
      );
    }

    return [...byId.values()].sort((a, b) =>
      a.at === b.at ? a.id.localeCompare(b.id) : a.at == null ? 1 : b.at == null ? -1 : b.at - a.at,
    );
  }, [isMain, owner, context, assistantName, avatarSrc, items, visits, teaEnabled, tea, sources, feeds]);

  const sourceErrors = useMemo(() => {
    if (!isMain) return [];
    const feedById = new Map(feeds.map((f) => [f.id, f]));
    return sources
      .filter((src) => src.enabled)
      .map((src) => {
        const feed = src.linkedFeedId ? feedById.get(src.linkedFeedId) : undefined;
        const err = src.lastError || feed?.lastError;
        return err ? { id: src.id, name: src.name, error: err } : null;
      })
      .filter((x): x is { id: string; name: string; error: string } => Boolean(x));
  }, [isMain, sources, feeds]);

  const alertCount = useMemo(
    () => cards.filter((c) => c.kind === "work_alert" && !c.acknowledged).length,
    [cards],
  );
  const filtered = useMemo(() => filterPhoneFeedCards(cards, filter), [cards, filter]);
  const sections = useMemo(() => groupPhoneFeedByTime(filtered), [filtered]);
  const selected = selectedId ? cards.find((c) => c.id === selectedId) ?? null : null;

  const persistPosition = (patch?: Partial<SavedJournalPosition>) => {
    const prev = journalPositions.get(scopeKey);
    const scrollTop = listScrollRef.current ? listScrollRef.current.scrollTop : (prev?.scrollTop ?? 0);
    journalPositions.set(scopeKey, {
      filter: patch?.filter ?? filter,
      scrollTop: patch?.scrollTop ?? scrollTop,
      lastSelectedId: patch?.lastSelectedId !== undefined ? patch.lastSelectedId : (prev?.lastSelectedId ?? null),
    });
  };

  useLayoutEffect(() => {
    if (selectedId) return;
    const el = listScrollRef.current;
    if (!el) return;
    const saved = journalPositions.get(scopeKey);
    if (saved) {
      el.scrollTop = saved.scrollTop;
      if (saved.lastSelectedId) {
        const rowBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button[data-entry-id]")).find(
          (b) => b.dataset.entryId === saved.lastSelectedId,
        );
        rowBtn?.focus?.({ preventScroll: true });
      }
    }
    const onScroll = () => {
      const prev = journalPositions.get(scopeKey);
      journalPositions.set(scopeKey, {
        filter: prev?.filter ?? filter,
        scrollTop: el.scrollTop,
        lastSelectedId: prev?.lastSelectedId ?? null,
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (scopeRef.current === scopeKey) {
        const prev = journalPositions.get(scopeKey);
        journalPositions.set(scopeKey, {
          filter: prev?.filter ?? filter,
          scrollTop: el.scrollTop,
          lastSelectedId: prev?.lastSelectedId ?? null,
        });
      }
    };
  }, [selectedId, scopeKey, filter]);

  const openSources = () => {
    persistPosition();
    if (onOpenSources) onOpenSources();
    else openPhone("sources");
  };

  const handleSelectCard = (card: PhoneFeedCardV2) => {
    persistPosition({ lastSelectedId: card.id });
    setFeedback(null);
    setSelectedId(card.id);
  };

  const isCardSaved = (card: PhoneFeedCardV2): boolean => {
    if (card.taskId) return true;
    return isWorkEntryImported(card, undefined, tasks);
  };

  const handleConvertToTask = async (card: PhoneFeedCardV2) => {
    if (busyAction || isCardSaved(card)) return;
    setBusyAction(`task:${card.id}`);
    setFeedback(null);
    try {
      if (card.feedItemRef) {
        const created = importUpstreamItemToBoard(card.feedItemRef.feedId, card.feedItemRef.itemId);
        setFeedback(created ? { text: "已加入日历任务" } : { text: "订阅条目已变更，未能转为任务", isError: true });
        return;
      }
      const res = await createTaskCardDurable({
        title: (card.title || card.summary || "动态待办").slice(0, 120),
        notes: (card.fullText || card.summary || "").slice(0, 4000) || undefined,
        dateKey: formatDateKey(),
        priority: "p1",
        executor: "human",
        source: "assistant",
        sourceRef: workEntryTaskRef(card),
      });
      if (res.outcome === "synced" || res.outcome === "local_pending") {
        setFeedback({ text: res.outcome === "synced" ? "已加入日历任务" : "已保存到本地待办，待连线同步" });
      } else {
        setFeedback({ text: res.error || res.message || "未能写入日历任务，请稍后重试", isError: true });
      }
    } catch {
      setFeedback({ text: "未能写入日历任务，请稍后重试", isError: true });
    } finally {
      setBusyAction(null);
    }
  };

  const handleAckNotice = async (card: PhoneFeedCardV2) => {
    const key = card.incidentKey || card.noticeId;
    if (!key || busyAction || card.acknowledged) return;
    setBusyAction(`ack:${card.id}`);
    setFeedback(null);
    try {
      const res = await ackAssistantIncident(key, "app");
      setFeedback(res.ok ? { text: "已标记为已读" } : { text: res.error || "确认失败，请稍后重试", isError: true });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenAgent = (target: PhoneWorkTarget) => {
    const live = liveStore.get();
    const settings = settingsStore.get();
    const freshCtx: ActivityContext = {
      server: settings.server,
      deviceId: settings.deviceId,
      self: settings.deviceId ? (live.devices[settings.deviceId] ?? null) : null,
      link: live.link,
      hasSnapshot: live.hasSnapshot,
      devices: live.devices,
      agents: live.agents,
    };
    if (!phoneAgentAvailable(freshCtx, target)) {
      setFeedback({ text: "原会话已变更或不可用", isError: true });
      return;
    }
    if (onOpenAgent) {
      if (onOpenAgent(target) === false) setFeedback({ text: "原会话已变更或不可用", isError: true });
      return;
    }
    const agent = (live.agents[target.deviceId] ?? []).find((a) => a.key === target.id);
    if (!agent) {
      setFeedback({ text: "原会话已变更或不可用", isError: true });
      return;
    }
    setWorkbenchMode("work");
    const sp = agentSpace(agent);
    if (agent.deviceId && sp) setSelectedSpace(`${agent.deviceId}\u0000${sp}`);
    openAgentTab(agent.key, canUseChatUi(agent) ? "chat" : "term");
  };

  const handleRefreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const enabled = sources.filter((s) => s.enabled);
      await Promise.allSettled(enabled.map((s) => refreshAssistantSource(s.id)));
      setFeedback({ text: "动态已刷新" });
    } finally {
      setRefreshing(false);
    }
  };

  const handleRetrySource = async (sourceId: string) => {
    if (retryingSourceId) return;
    setRetryingSourceId(sourceId);
    try {
      const count = await refreshAssistantSource(sourceId);
      setFeedback({ text: count > 0 ? `已刷新 ${count} 条动态` : "已重试刷新订阅" });
    } catch {
      setFeedback({ text: "同步仍失败，请检查订阅地址", isError: true });
    } finally {
      setRetryingSourceId(null);
    }
  };

  if (selectedId) {
    const originalUrl = selected ? safeJournalOriginalUrl(selected.url) : null;
    const savedTask = selected ? isCardSaved(selected) : false;
    const canConvert = Boolean(selected && isMain && selected.canConvertToTask);
    const canAck = Boolean(selected && isMain && selected.noticeId && !selected.acknowledged);
    return (
      <section className="ap-page rd-panel phone-brief" data-testid="phone-journal-detail">
        <div className="ap-page-head">
          <PocketIconButton
            size="sm"
            aria-label="返回动态"
            data-testid="phone-journal-detail-back"
            onClick={() => {
              setFeedback(null);
              setSelectedId(null);
            }}
          >
            <ArrowLeft size={16} />
          </PocketIconButton>
          <strong className="truncate">{selected?.actor.name || "动态详情"}</strong>
          {selected?.statusChip.label ? (
            <span className={`pfc-chip is-${selected.statusChip.tone}`}>
              {selected.statusChip.label}
            </span>
          ) : null}
        </div>
        <div className="ap-page-scroll">
          {selected ? (
            <article className="phone-brief-copy">
              <h3>{selected.title}</h3>
              {selected.at != null && Number.isFinite(selected.at) && (
                <time>{new Date(selected.at).toLocaleString()}</time>
              )}
              <p data-testid="phone-journal-fulltext">{selected.fullText || selected.summary}</p>
              {feedback && (
                <div
                  role={feedback.isError ? "alert" : "status"}
                  className="ap-note"
                  data-testid="phone-journal-feedback"
                >
                  {feedback.text}
                </div>
              )}
              <div
                className="phone-journal-actions"
                style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}
              >
                {originalUrl && (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    className="phone-brief-open"
                    data-testid="phone-journal-original"
                    title={originalUrl.href}
                    onClick={(event) => {
                      if (onOpenUrl) onOpenUrl(originalUrl.href, selected.title);
                      else openChatOrDocUrl(originalUrl.href, { title: selected.title, event });
                    }}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    打开原文
                    <span className="truncate">{originalUrl.host}</span>
                  </PocketButton>
                )}
                {canConvert && (
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="phone-journal-to-task"
                    disabled={savedTask || busyAction === `task:${selected.id}`}
                    onClick={() => void handleConvertToTask(selected)}
                  >
                    <ListPlus size={14} aria-hidden="true" />
                    {savedTask ? "已转任务" : busyAction === `task:${selected.id}` ? "正在保存…" : "转为任务"}
                  </PocketButton>
                )}
                {canAck && (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="phone-journal-ack-notice"
                    disabled={busyAction === `ack:${selected.id}`}
                    onClick={() => void handleAckNotice(selected)}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                    {busyAction === `ack:${selected.id}` ? "确认中…" : "确认已读"}
                  </PocketButton>
                )}
                {selected.target && (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="phone-journal-open-agent"
                    onClick={() => handleOpenAgent(selected.target!)}
                  >
                    <ArrowUpRight size={14} aria-hidden="true" />
                    打开原会话
                  </PocketButton>
                )}
                {selected.partnerRoomId && (
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onClick={() => openPartnerPage({ kind: "room", id: selected.partnerRoomId!, from: "partners" })}
                  >
                    <ArrowUpRight size={14} aria-hidden="true" />
                    进入伙伴对话
                  </PocketButton>
                )}
              </div>
            </article>
          ) : (
            <p className="ap-note">这条动态已不可用</p>
          )}
        </div>
      </section>
    );
  }

  let runningIdx = 0;

  return (
    <section className="ap-page rd-panel rd-journal pfc-feed-page" data-testid="phone-journal-tab">
      <header className="pfc-topbar">
        <div className="pfc-topbar-row">
          <h2 className="pfc-topbar-title">动态</h2>
          {isMain ? (
            <PocketIconButton
              size="sm"
              aria-label="刷新动态"
              tooltip="刷新动态"
              disabled={refreshing}
              data-testid="phone-journal-refresh-btn"
              onClick={() => void handleRefreshAll()}
            >
              <RefreshCw size={14} />
            </PocketIconButton>
          ) : null}
        </div>
        {isMain ? (
          <nav className="pfc-filters" aria-label="筛选动态">
            {FEED_FILTERS.map(([id, label]) => (
              <PocketButton
                key={id}
                size="sm"
                variant="ghost"
                className="pfc-filter-pill"
                aria-pressed={filter === id}
                data-testid={`phone-journal-filter-${id}`}
                onClick={() => {
                  setFilter(id);
                  persistPosition({ filter: id, scrollTop: 0, lastSelectedId: null });
                }}
              >
                <span>{label}</span>
                {id === "alerts" && alertCount > 0 ? (
                  <span className="pfc-filter-badge mono">{alertCount}</span>
                ) : null}
              </PocketButton>
            ))}
          </nav>
        ) : null}
      </header>

      <div className="pfc-scroll" ref={listScrollRef} data-testid="phone-journal-list">
        {feedback && (
          <div role={feedback.isError ? "alert" : "status"} className="ap-note" data-testid="phone-journal-feedback">
            {feedback.text}
          </div>
        )}
        {isMain && sourceErrors.length > 0 && (
          <div className="rd-wire" data-testid="phone-journal-errors" role="alert">
            {sourceErrors.map((src) => (
              <div key={src.id} className="phone-feed-line">
                <span className="truncate">
                  {src.name} 同步异常：{src.error}
                </span>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid={`phone-journal-retry-${src.id}`}
                  disabled={retryingSourceId === src.id}
                  onClick={() => void handleRetrySource(src.id)}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  {retryingSourceId === src.id ? "重试中" : "重试"}
                </PocketButton>
              </div>
            ))}
            <PocketButton size="sm" variant="ghost" data-testid="phone-journal-sources-btn" onClick={openSources}>
              <Rss size={14} aria-hidden="true" />
              检查订阅
            </PocketButton>
          </div>
        )}

        {!isMain ? (
          <div className="ap-empty" data-testid="phone-journal-empty">
            <Activity size={26} strokeWidth={1.6} aria-hidden="true" />
            <strong>{assistantName}的动态</strong>
            <p>这里只显示这位助理自己的动态进展。</p>
          </div>
        ) : sections.length === 0 ? (
          <div className="ap-empty" data-testid="phone-journal-empty">
            <Activity size={26} strokeWidth={1.6} aria-hidden="true" />
            <strong>{FEED_EMPTY[filter]}</strong>
            {filter === "all" && !sourceErrors.length && (
              <p>工作进展、重要提醒、伙伴加密动态和订阅更新都会整理到这里。</p>
            )}
          </div>
        ) : (
          sections.map((section) => (
            <div key={section.bucket} className="pfc-section" data-testid={`phone-feed-section-${section.bucket}`}>
              <div className="pfc-section-head">{section.label}</div>
              {section.cards.map((card) => {
                const idx = runningIdx++;
                return (
                  <PhoneFeedCard
                    key={card.id}
                    card={card}
                    index={idx}
                    savedTask={isCardSaved(card)}
                    busyAction={busyAction}
                    onSelect={handleSelectCard}
                    onConvertToTask={isMain ? (c) => void handleConvertToTask(c) : undefined}
                    onAckNotice={isMain ? (c) => void handleAckNotice(c) : undefined}
                    onOpenAgent={card.target ? (c) => handleOpenAgent(c.target!) : undefined}
                    onOpenPartnerRoom={(roomId) =>
                      openPartnerPage({ kind: "room", id: roomId, from: "partners" })
                    }
                  />
                );
              })}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
