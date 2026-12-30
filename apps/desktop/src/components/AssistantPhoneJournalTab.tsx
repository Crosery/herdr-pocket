import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, CheckCircle2, ExternalLink, ListPlus, Newspaper, RefreshCw, Rss } from "lucide-react";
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
} from "../../../../packages/protocol/src/phoneWorkActivity.ts";
import { ackAssistantIncident, assistantStore } from "../lib/assistant";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { assistantSourcesStore, refreshAssistantSource } from "../lib/assistantSourcesStore";
import { classifyLinkUrl, openChatOrDocUrl } from "../lib/inAppLinkRouter";
import { briefKey } from "../lib/phoneInbox";
import { openPhone } from "../lib/phoneNavigation";
import { agentSpace, liveStore, settingsStore } from "../lib/store";
import {
  createTaskCardDurable,
  formatDateKey,
  importUpstreamItemToBoard,
  taskBoardStore,
  type UpstreamFeed,
  type UpstreamFeedItem,
} from "../lib/taskBoardStore";
import { canUseChatUi } from "../shell/agentInfo";
import { openAgentTab, setSelectedSpace, setWorkbenchMode } from "../shell/shellStore";
import { PocketButton, PocketIconButton } from "./PocketUI";
import "../styles/phone-sources.css";

type Source = { id: string; name: string; enabled: boolean; linkedFeedId?: string; lastError?: string };

/** A source can be disabled while cached entries remain on the device. Do
 * not promote those entries or manufacture dates for untimed items. */
export function journalFeed(sources: readonly Source[], feeds: readonly UpstreamFeed[]) {
  const linked = new Map(feeds.filter(feed => feed.enabled).map(feed => [feed.id, feed]));
  const channels = sources.filter(s => s.enabled).map(source => ({
    source,
    items: source.linkedFeedId
      ? (linked.get(source.linkedFeedId)?.items ?? []).filter(item => item.feedId === source.linkedFeedId)
      : [],
  }));
  const news = channels.flatMap(({ source, items }) => items.map(item => ({ source, item })))
    .sort((a, b) => (b.item.publishedAt ?? 0) - (a.item.publishedAt ?? 0));
  return { channels, news };
}

export function usePhoneBriefs(assistantId: string): ReturnType<typeof journalFeed>["news"] {
  const sources = assistantSourcesStore.use(s => assistantId === "main" ? s.sources : null);
  const feeds = taskBoardStore.use(s => assistantId === "main" ? s.feeds : null);
  return useMemo(() => sources && feeds ? journalFeed(sources, feeds).news : [], [sources, feeds]);
}

export function PhoneBriefDetail({ brief, onBack }: {
  brief: ReturnType<typeof journalFeed>["news"][number];
  onBack: () => void;
}) {
  // The object retained by a route can outlive an account switch, unsubscribe or feed refresh.
  const assistantId = assistantPhoneStore.use(s => s.activeAssistantId);
  const key = briefKey(brief);
  const current = usePhoneBriefs(assistantId).find(entry => briefKey(entry) === key);
  const item = current?.item;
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
            {item.summary && <p>{item.summary}</p>}
          </article>
        ) : <p className="ap-note">这条订阅已不可用</p>}
      </div>
    </section>
  );
}

export type PhoneJournalFilter = "all" | "work" | "subscriptions" | "mine";

export interface DesktopJournalEntry {
  id: string;
  at?: number;
  category: "work" | "subscriptions" | "mine";
  title: string;
  status: string;
  source: string;
  detail: string;
  fullText?: string;
  url?: string;
  noticeId?: string;
  taskId?: string;
  incidentKey?: string;
  acknowledged?: boolean;
  target?: PhoneWorkTarget;
  feedItem?: { feedId: string; item: UpstreamFeedItem };
}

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

const JOURNAL_FILTERS: ReadonlyArray<readonly [PhoneJournalFilter, string]> = [
  ["all", "全部"],
  ["work", "工作与通知"],
  ["subscriptions", "订阅"],
  ["mine", "我的操作"],
];

const JOURNAL_EMPTY: Record<PhoneJournalFilter, string> = {
  all: "还没有新的动态",
  work: "暂无工作进展或通知",
  subscriptions: "暂无订阅更新",
  mine: "还没有操作记录",
};

export interface AssistantPhoneJournalTabProps {
  assistantId?: string;
  assistantName?: string;
  assistantGeneration?: string | number;
  visits?: readonly Visit[];
  onOpenSources?: () => void;
  onOpenAgent?: (target: PhoneWorkTarget) => boolean | void;
  onOpenUrl?: (href: string, title: string) => void;
}

export function AssistantPhoneJournalTab({
  assistantId: assistantIdProp,
  assistantName: assistantNameProp,
  assistantGeneration,
  visits,
  onOpenSources,
  onOpenAgent,
  onOpenUrl,
}: AssistantPhoneJournalTabProps = {}) {
  const storeAssistantId = assistantPhoneStore.use(s => s.activeAssistantId);
  const storeAssistantName = assistantPhoneStore.use(
    s => s.assistants.find(a => a.id === (assistantIdProp ?? s.activeAssistantId))?.name,
  );
  const assistantId = assistantIdProp ?? storeAssistantId;
  const assistantName = assistantNameProp ?? storeAssistantName ?? "助理";
  const isMain = assistantId === "main";

  const server = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const link = liveStore.use(s => s.link);
  const hasSnapshot = liveStore.use(s => s.hasSnapshot);
  const devices = liveStore.use(s => s.devices);
  const agents = liveStore.use(s => s.agents);
  const self = deviceId ? (devices[deviceId] ?? null) : null;
  const items = assistantStore.use(s => (isMain ? s.items : []));
  const sources = assistantSourcesStore.use(s => (isMain ? s.sources : []));
  const feeds = taskBoardStore.use(s => (isMain ? s.feeds : []));
  const tasks = taskBoardStore.use(s => (isMain ? s.tasks : []));

  syncJournalViewerScope(server, deviceId);
  const scopeKey = JSON.stringify([server ?? "", deviceId ?? "", assistantId, assistantGeneration ?? ""]);
  const initialPos = journalPositions.get(scopeKey);

  const [filter, setFilter] = useState<PhoneJournalFilter>(initialPos?.filter ?? "all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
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

  const entries = useMemo<DesktopJournalEntry[]>(() => {
    if (!isMain) return [];
    const byId = new Map<string, DesktopJournalEntry>();
    const addWork = (row: WorkEntry) => {
      const prev = byId.get(row.id);
      if (!prev || (prev.at ?? 0) <= row.at) byId.set(row.id, { ...row });
    };
    if (owner) {
      workActivity({ context, assistantName, items, visits }, addWork);
    }
    const { news } = journalFeed(sources, feeds);
    for (const brief of news) {
      const key = "brief:" + briefKey(brief);
      byId.set(key, {
        id: key,
        at: brief.item.publishedAt,
        category: "subscriptions",
        title: brief.item.title,
        status: "订阅",
        source: brief.source.name,
        detail: brief.item.summary || brief.source.name,
        fullText: brief.item.summary || undefined,
        url: brief.item.url,
        taskId: brief.item.importedTaskId,
        feedItem: { feedId: brief.item.feedId, item: brief.item },
      });
    }
    return [...byId.values()].sort((a, b) =>
      a.at === b.at ? a.id.localeCompare(b.id) : a.at == null ? 1 : b.at == null ? -1 : b.at - a.at,
    );
  }, [isMain, owner, context, assistantName, items, visits, sources, feeds]);

  const sourceErrors = useMemo(() => {
    if (!isMain) return [];
    const feedById = new Map(feeds.map(f => [f.id, f]));
    return sources
      .filter(src => src.enabled)
      .map(src => {
        const feed = src.linkedFeedId ? feedById.get(src.linkedFeedId) : undefined;
        const err = src.lastError || feed?.lastError;
        return err ? { id: src.id, name: src.name, error: err } : null;
      })
      .filter((x): x is { id: string; name: string; error: string } => Boolean(x));
  }, [isMain, sources, feeds]);

  // Preserve the chosen category during sync, but never present it as the empty feed.
  const hasEntries = entries.length > 0;
  const filtered = useMemo(
    () => (filter === "all" ? entries : entries.filter(e => e.category === filter)),
    [entries, filter],
  );
  const selected = selectedId ? entries.find(e => e.id === selectedId) ?? null : null;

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
        const rowBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button[data-entry-id]"))
          .find(b => b.dataset.entryId === saved.lastSelectedId);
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

  const handleSelectRow = (entry: DesktopJournalEntry) => {
    persistPosition({ lastSelectedId: entry.id });
    setFeedback(null);
    setSelectedId(entry.id);
  };

  const handleBackToList = () => {
    setFeedback(null);
    setSelectedId(null);
  };

  const isEntrySaved = (entry: DesktopJournalEntry): boolean => {
    if (entry.feedItem) return Boolean(entry.feedItem.item.importedTaskId);
    return isWorkEntryImported(entry, undefined, tasks);
  };

  const handleConvertToTask = async (entry: DesktopJournalEntry) => {
    if (busyAction || isEntrySaved(entry)) return;
    setBusyAction("task");
    setFeedback(null);
    try {
      if (entry.feedItem) {
        const created = importUpstreamItemToBoard(entry.feedItem.feedId, entry.feedItem.item.id);
        setFeedback(created ? { text: "已加入日历任务" } : { text: "订阅条目已变更，未能转为任务", isError: true });
        return;
      }
      const res = await createTaskCardDurable({
        title: (entry.title || entry.detail || "动态待办").slice(0, 120),
        notes: (entry.fullText || entry.detail || "").slice(0, 4000) || undefined,
        dateKey: formatDateKey(),
        priority: "p1",
        executor: "human",
        source: "assistant",
        sourceRef: workEntryTaskRef(entry),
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

  const handleAckNotice = async (entry: DesktopJournalEntry) => {
    const key = entry.incidentKey || entry.noticeId;
    if (!key || busyAction || entry.acknowledged) return;
    setBusyAction("ack");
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
    const agent = (live.agents[target.deviceId] ?? []).find(a => a.key === target.id);
    if (!agent) {
      setFeedback({ text: "原会话已变更或不可用", isError: true });
      return;
    }
    setWorkbenchMode("work");
    const sp = agentSpace(agent);
    if (agent.deviceId && sp) setSelectedSpace(`${agent.deviceId}\u0000${sp}`);
    openAgentTab(agent.key, canUseChatUi(agent) ? "chat" : "term");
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
    const savedTask = selected ? isEntrySaved(selected) : false;
    const canConvert = Boolean(selected && isMain && (selected.feedItem || selected.category === "work"));
    const canAck = Boolean(selected && isMain && selected.noticeId && !selected.acknowledged);
    return (
      <section className="ap-page rd-panel phone-brief" data-testid="phone-journal-detail">
        <div className="ap-page-head">
          <PocketIconButton size="sm" aria-label="返回动态" data-testid="phone-journal-detail-back" onClick={handleBackToList}>
            <ArrowLeft size={16} />
          </PocketIconButton>
          <strong className="truncate">{selected?.source || "动态详情"}</strong>
          {selected?.status && <small>{selected.status}</small>}
        </div>
        <div className="ap-page-scroll">
          {selected ? (
            <article className="phone-brief-copy">
              <h3>{selected.title}</h3>
              {selected.at != null && Number.isFinite(selected.at) && (
                <time>{new Date(selected.at).toLocaleString()}</time>
              )}
              <p data-testid="phone-journal-fulltext">{selected.fullText || selected.detail}</p>
              {feedback && (
                <div role={feedback.isError ? "alert" : "status"} className="ap-note" data-testid="phone-journal-feedback">
                  {feedback.text}
                </div>
              )}
              <div className="phone-journal-actions" style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                {originalUrl && (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    className="phone-brief-open"
                    data-testid="phone-journal-original"
                    title={originalUrl.href}
                    onClick={event => {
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
                    disabled={savedTask || busyAction === "task"}
                    onClick={() => void handleConvertToTask(selected)}
                  >
                    <ListPlus size={14} aria-hidden="true" />
                    {savedTask ? "已转任务" : busyAction === "task" ? "正在保存…" : "转为任务"}
                  </PocketButton>
                )}
                {canAck && (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="phone-journal-ack-notice"
                    disabled={busyAction === "ack"}
                    onClick={() => void handleAckNotice(selected)}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                    {busyAction === "ack" ? "确认中…" : "确认已读"}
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
              </div>
            </article>
          ) : (
            <p className="ap-note">这条动态已不可用</p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="ap-page rd-panel rd-journal" data-testid="phone-journal-tab">
      {isMain && hasEntries && (
        <div className="ap-page-head ap-journal-head" style={{ flexDirection: "column", alignItems: "stretch" }}>
          <nav className="ap-journal-filters" aria-label="筛选动态">
            <strong>动态</strong>
            {JOURNAL_FILTERS.map(([id, label]) => (
              <PocketButton
                key={id}
                size="sm"
                variant="ghost"
                aria-pressed={filter === id}
                aria-label={id === "all" && !filtered.length ? "查看全部动态" : undefined}
                data-testid={`phone-journal-filter-${id}`}
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
                onClick={() => {
                  setFilter(id);
                  persistPosition({ filter: id, scrollTop: 0, lastSelectedId: null });
                }}
              >
                {label}
              </PocketButton>
            ))}
          </nav>
        </div>
      )}
      <div className="ap-page-scroll" ref={listScrollRef} data-testid="phone-journal-list">
        {feedback && (
          <div role={feedback.isError ? "alert" : "status"} className="ap-note" data-testid="phone-journal-feedback">
            {feedback.text}
          </div>
        )}
        {isMain && sourceErrors.length > 0 && (
          <div className="rd-wire" data-testid="phone-journal-errors" role="alert">
            {sourceErrors.map(src => (
              <div key={src.id} className="phone-feed-line">
                <span className="truncate">{src.name} 同步异常：{src.error}</span>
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
            <strong>{assistantName}的动态</strong>
            <p>这里只显示这位助理自己的动态。</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="ap-empty" data-testid="phone-journal-empty">
            <Newspaper size={28} strokeWidth={1.5} aria-hidden="true" />
            <strong>{JOURNAL_EMPTY[hasEntries ? filter : "all"]}</strong>
            {!hasEntries && !sourceErrors.length && <p>工作进展、通知和订阅更新都在这里。</p>}
          </div>
        ) : (
          <ul className="ap-thread-list" aria-label="动态列表">
            {filtered.map((entry, idx) => {
              const saved = isEntrySaved(entry);
              return (
                <li key={entry.id}>
                  <PocketButton
                    variant="ghost"
                    className="ap-row"
                    data-testid={`phone-journal-row-${idx}`}
                    data-entry-id={entry.id}
                    onClick={() => handleSelectRow(entry)}
                  >
                    <span className="ap-row-main">
                      <span className="ap-row-top">
                        <strong className="ap-row-title truncate">{entry.title}</strong>
                        {entry.at != null && Number.isFinite(entry.at) && (
                          <time className="ap-row-time mono">
                            {new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                          </time>
                        )}
                      </span>
                      <span className="ap-row-snippet truncate">{entry.detail}</span>
                      <span className="ap-row-foot">
                        <span className="ap-status-chip truncate">
                          {entry.status}{entry.source ? ` · ${entry.source}` : ""}
                        </span>
                        {saved && <span className="ap-status-chip">已转任务</span>}
                      </span>
                    </span>
                  </PocketButton>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
