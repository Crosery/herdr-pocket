/**
 * Top-left sole "对话" trigger pill + spring suction multi-session floating popover.
 *
 * Features:
 * - Single-assistant multi-session list with deterministic 5-tier hot/cold ranking:
 *   Pinned > Live (running / needs_you) > Hot (<= 48h, cap 6) > Cold (auto-folded) > Archived.
 * - Quick fuzzy/multi-term search across all tiers (including cold & archived).
 * - 1-click "+ 新对话" (and Cmd/Ctrl+N when popover is open), inline rename, pin, archive/restore.
 * - Smooth spring suction motion anchored to the top-left trigger, reversible via Esc / click outside.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  X,
} from "lucide-react";
import {
  filterAssistantThreads,
  MAIN_ASSISTANT_THREAD_ID,
  type AssistantThreadSummary,
} from "@herdr-pocket/protocol";
import {
  archiveAssistantThread,
  assistantThreadStore,
  createAssistantThread,
  getRankedAssistantThreads,
  renameAssistantThread,
  selectAssistantThread,
  syncLiveAssistantThread,
  togglePinAssistantThread,
} from "../lib/assistantThreadStore";
import { assistantStore } from "../lib/assistant";
import { PocketButton, PocketIconButton, PocketInput } from "./PocketUI";
import "../styles/assistant-thread-suction.css";

function formatRelativeThreadTime(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  const nowDate = new Date(now);
  const startToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const d = new Date(ts);
  if (ts >= startToday) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  if (ts >= startToday - 86_400_000) return "昨天";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export interface AssistantThreadSuctionPopoverProps {
  assistantId?: string;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  onThreadSelected?: (threadId: string) => void;
}

export const AssistantThreadSuctionPopover = memo(function AssistantThreadSuctionPopover({
  assistantId = "main",
  open: controlledOpen,
  onOpenChange,
  onThreadSelected,
}: AssistantThreadSuctionPopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const threadState = assistantThreadStore.use((s) => s);
  const liveItems = assistantStore.use((s) => s.items);
  const liveBusy = assistantStore.use((s) => s.busy);

  const [query, setQuery] = useState("");
  const [coldExpanded, setColdExpanded] = useState(false);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (assistantId === "main") {
      syncLiveAssistantThread("main");
    }
  }, [assistantId, liveItems, liveBusy]);

  const now = useMemo(() => Date.now(), [threadState, open]);
  const ranked = useMemo(
    () => getRankedAssistantThreads(threadState, assistantId, now),
    [threadState, assistantId, now],
  );
  const activeId = threadState.activeThreadIdByAssistant[assistantId] || MAIN_ASSISTANT_THREAD_ID;
  const activeThread = useMemo(
    () => ranked.ordered.find((t) => t.id === activeId) ?? ranked.ordered[0],
    [ranked.ordered, activeId],
  );

  const liveRunningCount = useMemo(
    () =>
      ranked.ordered.filter(
        (t) => t.status === "running" || t.status === "needs_you",
      ).length,
    [ranked.ordered],
  );

  const isSearching = query.trim().length > 0;
  const searchHits = useMemo(
    () => (isSearching ? filterAssistantThreads(ranked.ordered, query) : []),
    [isSearching, ranked.ordered, query],
  );

  const closePopover = useCallback(() => {
    setOpen(false);
    setRenamingId(null);
    setQuery("");
    setColdExpanded(false);
    setArchivedExpanded(false);
  }, [setOpen]);

  const handleSelect = useCallback(
    (id: string) => {
      selectAssistantThread(id, assistantId);
      onThreadSelected?.(id);
      closePopover();
    },
    [assistantId, onThreadSelected, closePopover],
  );

  const handleCreate = useCallback(() => {
    const created = createAssistantThread({ assistantId });
    onThreadSelected?.(created.id);
    closePopover();
  }, [assistantId, onThreadSelected, closePopover]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && !wrapRef.current?.contains(target)) {
        closePopover();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        if (renamingId) {
          setRenamingId(null);
        } else {
          closePopover();
          wrapRef.current?.querySelector<HTMLButtonElement>('[data-testid="assistant-threads-trigger"]')?.focus({ preventScroll: true });
        }
      } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "n") {
        ev.preventDefault();
        handleCreate();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    const raf = requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, renamingId, closePopover, handleCreate]);

  const commitRename = (id: string) => {
    if (renameDraft.trim()) {
      renameAssistantThread(id, renameDraft.trim(), assistantId);
    }
    setRenamingId(null);
    setRenameDraft("");
  };

  const renderRow = (thread: AssistantThreadSummary) => {
    const isActive = thread.id === activeId;
    const isEditing = renamingId === thread.id;
    const isLive = thread.status === "running" || thread.status === "needs_you";
    const isArchived = thread.status === "archived";

    return (
      <div
        key={thread.id}
        className={`ats-row${isActive ? " is-active" : ""}${isArchived ? " is-archived" : ""}`}
        data-testid={`assistant-thread-row-${thread.id}`}
        data-thread-tier={thread.tier}
        data-thread-status={thread.status}
      >
        {isEditing ? (
          <div className="ats-rename-wrap">
            <PocketInput
              value={renameDraft}
              autoFocus
              aria-label="重命名对话"
              data-testid={`assistant-thread-rename-input-${thread.id}`}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename(thread.id);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenamingId(null);
                }
              }}
            />
            <PocketIconButton
              size="sm"
              aria-label="保存名称"
              onClick={() => commitRename(thread.id)}
            >
              <Check size={13} />
            </PocketIconButton>
          </div>
        ) : (
          <>
            <button
              type="button"
              className="ats-row-main"
              aria-current={isActive ? "true" : undefined}
              onClick={() => handleSelect(thread.id)}
            >
              <span className="ats-row-head">
                <span className="ats-row-title-wrap">
                  {thread.pinned ? (
                    <Pin size={11} className="ats-pin-ic" aria-hidden="true" />
                  ) : isLive ? (
                    <span
                      className={`ats-live-dot is-${thread.status}`}
                      aria-hidden="true"
                    />
                  ) : null}
                  <strong className="ats-row-title truncate">{thread.title}</strong>
                </span>
                <span className="ats-row-meta">
                  {thread.status === "running" ? (
                    <span className="ats-state-pill is-running">运行中</span>
                  ) : thread.status === "needs_you" ? (
                    <span className="ats-state-pill is-needs-you">待确认</span>
                  ) : null}
                  <time className="ats-row-time mono">
                    {formatRelativeThreadTime(thread.lastActiveAt, now)}
                  </time>
                </span>
              </span>
              <span className="ats-row-preview truncate">{thread.preview}</span>
            </button>
            <div className="ats-row-actions">
              <PocketIconButton
                size="sm"
                tooltip={thread.pinned ? "取消置顶" : "置顶对话"}
                data-testid={`assistant-thread-pin-${thread.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePinAssistantThread(thread.id, assistantId);
                }}
              >
                {thread.pinned ? <PinOff size={12} /> : <Pin size={12} />}
              </PocketIconButton>
              <PocketIconButton
                size="sm"
                tooltip="重命名"
                data-testid={`assistant-thread-rename-${thread.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setRenamingId(thread.id);
                  setRenameDraft(thread.title);
                }}
              >
                <Pencil size={12} />
              </PocketIconButton>
              <PocketIconButton
                size="sm"
                tooltip={isArchived ? "恢复对话" : "归档对话"}
                data-testid={`assistant-thread-archive-${thread.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  archiveAssistantThread(thread.id, !isArchived, assistantId);
                }}
              >
                {isArchived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
              </PocketIconButton>
            </div>
          </>
        )}
      </div>
    );
  };

  const pinnedAndLive = [...ranked.pinned, ...ranked.live];

  return (
    <div className="ats-anchor" ref={wrapRef}>
      <PocketButton
        variant="ghost"
        size="sm"
        className={`ats-trigger${open ? " is-open" : ""}`}
        data-testid="assistant-threads-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`对话列表，当前：${activeThread?.title ?? "对话"}`}
        onClick={() => setOpen(!open)}
      >
        <MessageSquare size={15} strokeWidth={1.85} aria-hidden="true" />
        <span className="ats-trigger-label">对话</span>
        {liveRunningCount > 0 ? (
          <span className="ats-trigger-live" data-testid="assistant-threads-live-count">
            <span className="ats-trigger-dot" aria-hidden="true" />
            <span className="mono">{liveRunningCount}</span>
          </span>
        ) : null}
        <ChevronDown size={13} className="ats-trigger-chevron" aria-hidden="true" />
      </PocketButton>

      {open ? (
        <section
          className="ats-popover"
          role="dialog"
          aria-label="多会话列表"
          data-testid="assistant-threads-popover"
        >
          <div className="ats-head">
            <label className="ats-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                className="ats-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜对话标题或内容…"
                aria-label="搜索对话"
                data-testid="assistant-threads-search"
              />
              {query ? (
                <button
                  type="button"
                  className="ats-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery("")}
                >
                  <X size={12} />
                </button>
              ) : null}
            </label>
            <PocketButton
              size="sm"
              variant="soft"
              className="ats-new-btn"
              data-testid="assistant-threads-new-btn"
              onClick={handleCreate}
            >
              <Plus size={13} aria-hidden="true" />
              <span>新对话</span>
            </PocketButton>
          </div>

          <div className="ats-body" data-testid="assistant-threads-list">
            {isSearching ? (
              searchHits.length > 0 ? (
                <div className="ats-group" data-testid="assistant-threads-search-results">
                  <div className="ats-group-label">匹配对话（{searchHits.length}）</div>
                  {searchHits.map(renderRow)}
                </div>
              ) : (
                <div className="ats-empty" data-testid="assistant-threads-empty">
                  没有找到匹配「{query.trim()}」的对话
                </div>
              )
            ) : (
              <>
                {pinnedAndLive.length > 0 ? (
                  <div className="ats-group" data-testid="assistant-threads-pinned-live">
                    <div className="ats-group-label">置顶与进行中</div>
                    {pinnedAndLive.map(renderRow)}
                  </div>
                ) : null}

                {ranked.hot.length > 0 ? (
                  <div className="ats-group" data-testid="assistant-threads-hot">
                    <div className="ats-group-label">近期热聊</div>
                    {ranked.hot.map(renderRow)}
                  </div>
                ) : null}

                {ranked.cold.length > 0 && coldExpanded ? (
                  <div className="ats-group" data-testid="assistant-threads-cold-list">
                    <div className="ats-group-label">较早对话</div>
                    {ranked.cold.map(renderRow)}
                  </div>
                ) : null}

                {ranked.archived.length > 0 && archivedExpanded ? (
                  <div className="ats-group" data-testid="assistant-threads-archived-list">
                    <div className="ats-group-label">已归档</div>
                    {ranked.archived.map(renderRow)}
                  </div>
                ) : null}
              </>
            )}
          </div>

          {!isSearching && (ranked.cold.length > 0 || ranked.archived.length > 0) ? (
            <footer className="ats-footer">
              {ranked.cold.length > 0 ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  className="ats-fold-btn"
                  aria-expanded={coldExpanded}
                  data-testid="assistant-threads-cold-toggle"
                  onClick={() => setColdExpanded((v) => !v)}
                >
                  {coldExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>较早对话（{ranked.cold.length}）</span>
                </PocketButton>
              ) : (
                <span />
              )}
              {ranked.archived.length > 0 ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  className="ats-fold-btn is-muted"
                  aria-expanded={archivedExpanded}
                  data-testid="assistant-threads-archived-toggle"
                  onClick={() => setArchivedExpanded((v) => !v)}
                >
                  <span>已归档（{ranked.archived.length}）</span>
                </PocketButton>
              ) : null}
            </footer>
          ) : null}
        </section>
      ) : null}
    </div>
  );
});
