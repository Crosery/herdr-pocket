/**
 * Desktop Companion Phone Memo List & Trash surface.
 *
 * Safety invariants:
 * - Honest cold/warm load errors with in-place Retry (never fakes an empty list when initial load failed).
 * - Unsynced local drafts (often the ONLY copy) require an explicit scope-fenced inline 2-step confirmation before deletion.
 * - Recently Deleted cards expand read-only full text so same-title notes differing only at the tail are distinguishable before acting.
 * - Permanent delete explicitly warns「永久删除这条及历史」with scope + memoId + expectedVersion fenced inline 2-step confirmation.
 */
import * as React from "react";
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
const useLayoutEffect = React.useLayoutEffect ?? useEffect;
import * as Lucide from "lucide-react";
const { Check, ChevronDown, ChevronUp, Plus, Search, X } = Lucide;
const AlertCircle = Lucide.AlertCircle ?? X, ArrowLeft = Lucide.ArrowLeft ?? X, Brain = Lucide.Brain ?? X, Copy = Lucide.Copy ?? Check, History = Lucide.History ?? X, ListChecks = Lucide.ListChecks ?? Check, MoreHorizontal = Lucide.MoreHorizontal ?? X, NotebookPen = Lucide.NotebookPen ?? Plus, Pin = Lucide.Pin ?? X, SquarePen = Lucide.SquarePen ?? Plus, RefreshCw = Lucide.RefreshCw ?? X, RotateCcw = Lucide.RotateCcw ?? X, Sparkles = Lucide.Sparkles ?? X, Trash2 = Lucide.Trash2 ?? X, WifiOff = Lucide.WifiOff ?? X;
import { deriveMemoTitleAndExcerpt, type AssistantMemoRecord, type AssistantMemoSearchHit } from "@herdr-pocket/protocol";
import type { LocalUnsyncedMemoDraft } from "../lib/phoneMemoStore";
import { PocketButton, PocketCheckbox, PocketIconButton } from "./PocketUI";

export interface ScopedMemoActionNotice {
  scopeKey: string;
  assistantId: string;
  text: string;
  isError: boolean;
}

export interface AssistantPhoneMemoListProps {
  assistantId: string;
  assistantName: string;
  scopeKey: string;
  generationUid?: string | null;
  inTrash: boolean;
  query: string;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  actionNotice: ScopedMemoActionNotice | null;
  unsyncedList: readonly LocalUnsyncedMemoDraft[];
  deletedCount: number;
  hits: readonly AssistantMemoSearchHit[];
  onBackToPhone?: () => void;
  onQueryChange: (next: string) => void;
  onToggleTrash: (next: boolean) => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onOpenEditor: (memoId: string, opts?: { createNew?: boolean }) => void;
  onRetryLoad: () => void;
  onDismissNotice: () => void;
  onDiscardDraft: (draft: LocalUnsyncedMemoDraft) => Promise<void>;
  onRestoreDeleted: (memo: AssistantMemoRecord) => Promise<void>;
  onPurgeDeleted: (memo: AssistantMemoRecord, expectedVersion: number) => Promise<void>;
  onLoadArchived?: () => Promise<{ ok: true; memos: AssistantMemoRecord[] } | { ok: false; error: string }>;
  onCopyArchived?: (memo: AssistantMemoRecord) => Promise<{ ok: true; memo: AssistantMemoRecord } | { ok: false; error: string }>;
}

type PendingConfirm =
  | { kind: "draft"; scopeKey: string; assistantId: string; targetId: string }
  | { kind: "purge"; scopeKey: string; assistantId: string; memoId: string; expectedVersion: number };

function fmtShortTime(ts: number): string {
  try {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return "";
  }
}

export const AssistantPhoneMemoList = memo(function AssistantPhoneMemoList({
  assistantId,
  assistantName,
  scopeKey,
  generationUid,
  inTrash,
  query,
  loaded,
  loading,
  error,
  actionNotice,
  unsyncedList,
  deletedCount,
  hits,
  onBackToPhone,
  onQueryChange,
  onToggleTrash,
  onOpenAdvancedMemories,
  onOpenEditor,
  onRetryLoad,
  onDismissNotice,
  onDiscardDraft,
  onRestoreDeleted,
  onPurgeDeleted,
  onLoadArchived,
  onCopyArchived,
}: AssistantPhoneMemoListProps) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [expandedTrashId, setExpandedTrashId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [archivedMemos, setArchivedMemos] = useState<AssistantMemoRecord[]>([]);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [copyingArchiveIds, setCopyingArchiveIds] = useState<Record<string, boolean>>({});
  const busyPurgeRef = useRef<string | null>(null);
  const archiveReqSeqRef = useRef(0);
  const copyScopeSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; archiveReqSeqRef.current += 1; copyScopeSeqRef.current += 1; };
  }, []);

  // Immediately drop any armed confirmation, expanded card, or archive panel whenever assistant/scope/view changes.
  useEffect(() => {
    archiveReqSeqRef.current += 1;
    copyScopeSeqRef.current += 1;
    setPendingConfirm(null);
    setExpandedTrashId(null);
    setArchiveOpen(false);
    setArchiveLoading(false);
    setArchiveError(null);
    setArchiveNotice(null);
    setArchivedMemos([]);
    setCopyingArchiveIds({});
  }, [assistantId, scopeKey, inTrash]);

  const closeArchive = () => {
    archiveReqSeqRef.current += 1;
    setArchiveOpen(false);
    setArchiveLoading(false);
    setArchivedMemos([]);
  };

  const handleToggleArchive = () => {
    if (archiveOpen) { closeArchive(); return; }
    if (!onLoadArchived) return;
    const reqSeq = ++archiveReqSeqRef.current;
    setArchiveOpen(true); setArchiveLoading(true); setArchiveError(null); setArchiveNotice(null); setArchivedMemos([]);
    void onLoadArchived().then((res) => {
      if (!mountedRef.current || archiveReqSeqRef.current !== reqSeq) return;
      setArchiveLoading(false);
      if (res.ok) setArchivedMemos(res.memos);
      else setArchiveError(res.error);
    });
  };

  const handleCopyArchived = async (memo: AssistantMemoRecord) => {
    if (copyingArchiveIds[memo.id] || !onCopyArchived) return;
    const opScopeSeq = copyScopeSeqRef.current;
    const opArchiveSeq = archiveReqSeqRef.current;
    setCopyingArchiveIds((prev) => ({ ...prev, [memo.id]: true }));
    setArchiveNotice(null);
    try {
      const res = await onCopyArchived(memo);
      if (!mountedRef.current || copyScopeSeqRef.current !== opScopeSeq || archiveReqSeqRef.current !== opArchiveSeq) return;
      setArchiveNotice(res.ok ? "已复制到当前备忘录，复制后助理也不会自动使用这条（已关闭 AI 参考）" : res.error);
    } finally {
      if (mountedRef.current && copyScopeSeqRef.current === opScopeSeq) {
        setCopyingArchiveIds((prev) => {
          if (!prev[memo.id]) return prev;
          const next = { ...prev };
          delete next[memo.id];
          return next;
        });
      }
    }
  };

  // If a trash item's version changed while permanent-delete confirmation was open, disarm so we never purge a newer version.
  useEffect(() => {
    if (!pendingConfirm || pendingConfirm.kind !== "purge") return;
    const match = hits.find((h) => h.memo.id === pendingConfirm.memoId)?.memo;
    if (!match || match.version !== pendingConfirm.expectedVersion) {
      setPendingConfirm(null);
    }
  }, [hits, pendingConfirm]);

  const scopedNotice =
    actionNotice && actionNotice.scopeKey === scopeKey && actionNotice.assistantId === assistantId
      ? actionNotice
      : null;

  const hasTools = deletedCount > 0 || Boolean(onOpenAdvancedMemories) || assistantId !== "main";
  const closeTools = () => {
    setToolsOpen(false);
    toolsTrigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => setToolsOpen(false), [scopeKey, inTrash]);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [archiveOpen, inTrash, query, scopeKey]);

  const coldLoadFailed = !loaded && Boolean(error);
  const suppressFakeEmpty = !inTrash && Boolean(error) && (!loaded || unsyncedList.length > 0);

  return (
    <section className="ap-page phone-memo-list" data-testid="phone-memo-list" aria-label={assistantName + " · 备忘录"}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !toolsOpen || e.nativeEvent.isComposing) return;
        e.stopPropagation();
        e.preventDefault();
        closeTools();
      }}>
      <div className="memo-list-head">
        {inTrash ? (
          <PocketIconButton size="sm" aria-label="返回备忘录" data-testid="phone-memo-trash-toggle" onClick={() => onToggleTrash(false)}>
            <ArrowLeft size={16} />
          </PocketIconButton>
        ) : onBackToPhone && (
          <PocketIconButton size="sm" aria-label="返回手机" data-testid="phone-memo-exit-btn" onClick={() => { onQueryChange(""); onBackToPhone(); }}>
            <ArrowLeft size={16} />
          </PocketIconButton>
        )}
        <label className="memo-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            className="pk-input"
            data-testid="phone-memo-search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            aria-label={inTrash ? "搜索最近删除" : "搜索" + assistantName + "的备忘录"}
            placeholder={inTrash ? "搜索最近删除" : "搜索备忘录"}
          />
        </label>
        {!inTrash && (
          <>
            <PocketButton variant="ghost" className="memo-create" data-testid="phone-memo-create-btn"
              aria-label="写备忘" title="写备忘" onClick={() => onOpenEditor("new", { createNew: true })}>
              <SquarePen size={17} aria-hidden="true" /><span>写备忘</span>
            </PocketButton>
            {hasTools && (
              <PocketIconButton ref={toolsTrigger} size="sm" aria-label="更多备忘录操作" aria-expanded={toolsOpen}
                data-testid="phone-memo-list-more" onClick={() => setToolsOpen((open) => !open)}>
                <MoreHorizontal size={18} />
              </PocketIconButton>
            )}
          </>
        )}
      </div>
      {!inTrash && hasTools && toolsOpen && (
        <div role="group" aria-label="更多备忘录操作" className="memo-commands">
          {onOpenAdvancedMemories && (
            <PocketButton size="sm" variant="ghost" data-testid="phone-memo-open-mesh-list"
              onClick={() => { closeTools(); onOpenAdvancedMemories({ assistantId, assistantName }); }}>
              <Brain size={15} /> 查看助理记忆
            </PocketButton>
          )}
          {assistantId !== "main" && (
            <PocketButton size="sm" variant="ghost" data-testid="phone-memo-archive-toggle"
              aria-expanded={archiveOpen} onClick={() => { closeTools(); handleToggleArchive(); }}>
              <History size={15} /> {archiveOpen ? "收起历史归档" : "以前的备忘录"}
            </PocketButton>
          )}
          {deletedCount > 0 && (
            <PocketButton size="sm" variant="ghost" data-testid="phone-memo-trash-toggle"
              onClick={() => { closeTools(); onToggleTrash(true); }}>
              <Trash2 size={15} /> 最近删除 ({deletedCount})
            </PocketButton>
          )}
        </div>
      )}
      <div className="ap-page-scroll memo-list-content" ref={results}>
        {!inTrash && archiveOpen && assistantId !== "main" && (
          <div data-testid="phone-memo-archive-panel" style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--ap-line, rgba(128,128,128,0.2))", background: "var(--ap-surface-soft, rgba(128,128,128,0.05))", fontSize: 11.5 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span style={{ fontWeight: 600 }}>以前的备忘录（只读）</span>
              <PocketIconButton size="sm" aria-label="关闭历史归档" onClick={closeArchive}><X size={12} /></PocketIconButton>
            </div>
            <div className="faint" style={{ fontSize: 10.5 }}>以前的备忘录仅可查看；复制后，助理也不会自动使用这条。</div>
            {archiveNotice && <div role="status" data-testid="phone-memo-archive-notice" style={{ fontSize: 11 }}>{archiveNotice}</div>}
            {archiveLoading ? (
              <div className="faint">加载中…</div>
            ) : archiveError ? (
              <div role="alert">{archiveError}</div>
            ) : archivedMemos.length === 0 ? (
              <div className="faint" data-testid="phone-memo-archive-empty">暂无以前的备忘录</div>
            ) : archivedMemos.map((item) => {
              const preview = deriveMemoTitleAndExcerpt(item.content);
              return (
                <div key={item.id} data-testid={`phone-memo-archive-item-${item.id}`} style={{ display: "flex", flexDirection: "column", gap: 4, padding: "6px 8px", borderRadius: 8, border: "1px solid var(--ap-line, rgba(128,128,128,0.16))" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span className="truncate" style={{ fontWeight: 600 }}>{preview.title || "历史备忘录"}</span>
                    <PocketButton size="sm" variant="soft" disabled={Boolean(copyingArchiveIds[item.id])} data-testid={`phone-memo-copy-archived-${item.id}`} onClick={() => void handleCopyArchived(item)}>
                      <Copy size={11} /> {copyingArchiveIds[item.id] ? "复制中…" : "复制到当前"}
                    </PocketButton>
                  </div>
                  <div className="faint" style={{ whiteSpace: "pre-wrap", maxHeight: 72, overflow: "auto", fontSize: 11 }}>{item.content}</div>
                </div>
              );
            })}
          </div>
        )}

        {error && (
          <div className="ap-note" role="alert" data-testid="phone-memo-load-error" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 9px", borderRadius: 9, fontSize: 11.5 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
              <AlertCircle size={13} style={{ flexShrink: 0 }} />
              <span>{error}</span>
            </span>
            <PocketButton size="sm" variant="soft" data-testid="phone-memo-retry-load" onClick={onRetryLoad}>
              <RefreshCw size={12} /> 重试
            </PocketButton>
          </div>
        )}

        {scopedNotice && (
          <div className="ap-note" role={scopedNotice.isError ? "alert" : "status"} data-testid="phone-memo-action-notice" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 9px", borderRadius: 9, fontSize: 11.5 }}>
            <span style={{ minWidth: 0 }}>{scopedNotice.text}</span>
            <PocketIconButton size="sm" aria-label="关闭提示" onClick={onDismissNotice}>
              <X size={12} />
            </PocketIconButton>
          </div>
        )}

        {unsyncedList.length > 0 && !inTrash && (
          <div className="memo-drafts" data-testid="phone-memo-unsynced-summary" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div className="ap-note" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "5px 8px", borderRadius: 8, fontSize: 11 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <WifiOff size={12} /> {unsyncedList.length} 条本地草稿暂未同步
              </span>
              <PocketButton size="sm" variant="ghost" onClick={() => onOpenEditor(unsyncedList[0]!.targetId)}>
                打开续写
              </PocketButton>
            </div>
            {unsyncedList.map((draft) => {
              const preview = deriveMemoTitleAndExcerpt(draft.content);
              const isArmed =
                pendingConfirm?.kind === "draft" &&
                pendingConfirm.scopeKey === scopeKey &&
                pendingConfirm.assistantId === assistantId &&
                pendingConfirm.targetId === draft.targetId;
              const draftSub =
                draft.persistedLocally === false
                  ? "存储已满 · 刷新将丢失"
                  : draft.stageOnly || !draft.error
                    ? "本地暂存 · 点击继续编辑"
                    : draft.error;
              return (
                <div key={draft.targetId} data-testid={`phone-memo-draft-${draft.targetId}`} style={{ display: "flex", flexDirection: "column", gap: 6, padding: "6px 8px", borderRadius: 8, border: "1px dashed var(--ap-line, rgba(128,128,128,0.28))", fontSize: 11.5 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <PocketButton variant="ghost" className="memo-draft-open" onClick={() => onOpenEditor(draft.targetId)}>
                      <strong className="truncate">{preview.title || "未命名草稿"}</strong>
                      <span>{draftSub}</span>
                    </PocketButton>
                    <PocketIconButton
                      size="sm"
                      aria-label="删除未同步草稿"
                      data-testid={`phone-memo-draft-discard-${draft.targetId}`}
                      onClick={() => setPendingConfirm(isArmed ? null : { kind: "draft", scopeKey, assistantId, targetId: draft.targetId })}
                    >
                      <X size={13} />
                    </PocketIconButton>
                  </div>
                  {isArmed && (
                    <div role="alert" data-testid={`phone-memo-draft-confirm-${draft.targetId}`} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, paddingTop: 4, borderTop: "1px solid var(--ap-line, rgba(128,128,128,0.16))", fontSize: 11 }}>
                      <span>删除这条本地未同步草稿后无法恢复</span>
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        <PocketButton size="sm" variant="ghost" data-testid={`phone-memo-draft-discard-cancel-${draft.targetId}`} onClick={() => setPendingConfirm(null)}>
                          取消
                        </PocketButton>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid={`phone-memo-draft-discard-confirm-${draft.targetId}`}
                          onClick={() => {
                            if (pendingConfirm.kind !== "draft" || pendingConfirm.scopeKey !== scopeKey || pendingConfirm.assistantId !== assistantId || pendingConfirm.targetId !== draft.targetId) return;
                            setPendingConfirm(null);
                            void onDiscardDraft(draft);
                          }}
                        >
                          确认删除
                        </PocketButton>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {hits.length === 0 ? (
          loading && !loaded ? (
            <div className="memo-empty" data-testid="phone-memo-loading" role="status">正在同步备忘录…</div>
          ) : coldLoadFailed || suppressFakeEmpty || (!inTrash && unsyncedList.length > 0 && !query.trim()) ? null : (
            <div className="memo-empty" data-testid="phone-memo-empty">
              {query.trim() ? <Search size={22} aria-hidden="true" /> : <NotebookPen size={24} strokeWidth={1.5} aria-hidden="true" />}
              <strong>{query.trim() ? "没有匹配的备忘录" : inTrash ? "最近删除为空" : "还没有备忘录"}</strong>
              {query.trim() && <PocketButton size="sm" variant="ghost" onClick={() => onQueryChange("")}>清除搜索</PocketButton>}
            </div>
          )
        ) : (
          hits.map(({ memo: item, title, excerpt }) => {
            const isExpanded = inTrash && expandedTrashId === item.id;
            const isPurgeArmed =
              inTrash &&
              pendingConfirm?.kind === "purge" &&
              pendingConfirm.scopeKey === scopeKey &&
              pendingConfirm.assistantId === assistantId &&
              pendingConfirm.memoId === item.id &&
              pendingConfirm.expectedVersion === item.version;
            return (
              <div
                key={item.id}
                data-testid={`phone-memo-card-${item.id}`}
                className="memo-item"
              >
                <PocketButton
                  variant="ghost"
                  className="memo-open"
                  aria-expanded={inTrash ? isExpanded : undefined}
                  data-testid={inTrash ? `phone-memo-trash-toggle-body-${item.id}` : `phone-memo-open-${item.id}`}
                  onClick={() => {
                    if (inTrash) setExpandedTrashId((prev) => (prev === item.id ? null : item.id));
                    else onOpenEditor(item.id);
                  }}
                >
                  <span className="memo-summary">
                    {item.pinned && <Pin size={13} aria-label="已置顶" />}
                    <strong className="truncate">{title}</strong>
                    {item.aiReferenceEnabled && <Sparkles size={12} aria-label="允许助理参考" />}
                    <time>{fmtShortTime(item.updatedAt)}</time>
                    {inTrash && (isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />)}
                  </span>
                  {inTrash && isExpanded ? (
                    <div
                      data-testid={`phone-memo-trash-body-${item.id}`}
                      style={{ fontSize: 12, lineHeight: 1.55, whiteSpace: "pre-wrap", wordBreak: "break-word", paddingTop: 4, borderTop: "1px solid var(--ap-line, rgba(128,128,128,0.14))" }}
                    >
                      {item.content}
                      <div className="faint" style={{ fontSize: 10.5, marginTop: 4 }}>
                        只读预览 · v{item.version}{item.previousVersions.length > 0 ? ` · 含 ${item.previousVersions.length} 条历史版本` : ""}
                      </div>
                    </div>
                  ) : excerpt && excerpt !== title ? (
                    <span className="memo-excerpt">{excerpt}</span>
                  ) : null}
                </PocketButton>
                {inTrash && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <PocketButton size="sm" variant="ghost" onClick={() => setExpandedTrashId((prev) => (prev === item.id ? null : item.id))}>
                        {isExpanded ? "收起全文" : "查看全文"}
                      </PocketButton>
                      <div style={{ display: "flex", gap: 6 }}>
                        <PocketButton size="sm" variant="soft" data-testid={`phone-memo-restore-${item.id}`} onClick={() => void onRestoreDeleted(item)}>
                          <RotateCcw size={12} /> 恢复
                        </PocketButton>
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          data-testid={`phone-memo-purge-${item.id}`}
                          onClick={() => {
                            if (isPurgeArmed) {
                              setPendingConfirm(null);
                            } else {
                              setExpandedTrashId(item.id);
                              setPendingConfirm({ kind: "purge", scopeKey, assistantId, memoId: item.id, expectedVersion: item.version });
                            }
                          }}
                        >
                          彻底删除
                        </PocketButton>
                      </div>
                    </div>
                    {isPurgeArmed && (
                      <div role="alert" data-testid={`phone-memo-purge-confirm-bar-${item.id}`} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "6px 8px", borderRadius: 8, background: "var(--ap-surface-soft, rgba(128,128,128,0.08))", border: "1px solid var(--ap-line, rgba(128,128,128,0.22))", fontSize: 11 }}>
                        <span>将永久删除这条及历史，无法恢复</span>
                        <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                          <PocketButton size="sm" variant="ghost" data-testid={`phone-memo-purge-cancel-${item.id}`} onClick={() => setPendingConfirm(null)}>
                            取消
                          </PocketButton>
                          <PocketButton
                            size="sm"
                            variant="soft"
                            data-testid={`phone-memo-purge-confirm-${item.id}`}
                            onClick={async () => {
                              if (pendingConfirm.kind !== "purge" || pendingConfirm.scopeKey !== scopeKey || pendingConfirm.assistantId !== assistantId || pendingConfirm.memoId !== item.id || pendingConfirm.expectedVersion !== item.version) return;
                              const flight = `${scopeKey}\0${item.id}\0${pendingConfirm.expectedVersion}`;
                              if (busyPurgeRef.current === flight) return;
                              busyPurgeRef.current = flight;
                              const confirmedVersion = pendingConfirm.expectedVersion;
                              setPendingConfirm(null);
                              try {
                                await onPurgeDeleted(item, confirmedVersion);
                              } finally {
                                if (busyPurgeRef.current === flight) busyPurgeRef.current = null;
                              }
                            }}
                          >
                            确认永久删除
                          </PocketButton>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
});

/** Offsets always refer to the unmodified draft, including indentation and line endings. */
type MemoBlock = {
  index: number;
  start: number;
  from: number;
  to: number;
  marker: string;
  checked: boolean;
};

function memoBlocks(text: string, source: boolean): MemoBlock[] {
  if (source) return [{ index: 0, start: 0, from: 0, to: text.length, marker: "", checked: false }];
  const blocks: MemoBlock[] = [];
  let start = 0;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const content = index < lines.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line;
    const match = /^[^\S\r\n]*[-*][^\S\r\n]*\[([ xX])\][^\S\r\n]*/.exec(content);
    const marker = match?.[0] ?? "";
    const to = start + content.length;
    const prev = blocks.at(-1);
    // Keep prose in a single native text field, even in long documents.
    if (prev && prev.index > 0 && !prev.marker && !marker) {
      prev.to = to;
    } else {
      blocks.push({ index, start, from: start + marker.length, to, marker, checked: Boolean(match?.[1]?.trim()) });
    }
    start += line.length + 1;
  });
  return blocks;
}

function visibleText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

// Native textareas expose LF offsets. Never reserialize the untouched part of a note.
function rawOffset(raw: string, offset: number): number {
  if (!raw.includes("\r")) return Math.min(raw.length, offset);
  let i = 0;
  for (let n = 0; i < raw.length && n < offset; n++) {
    i += raw[i] === "\r" && raw[i + 1] === "\n" ? 2 : 1;
  }
  return i;
}

function applyTextDelta(raw: string, value: string, eol: string): string {
  if (!raw.includes("\r")) return eol === "\n" ? value : value.replaceAll("\n", eol);
  const prev = visibleText(raw);
  let left = 0;
  while (left < prev.length && prev[left] === value[left]) left++;
  let end = prev.length;
  let nextEnd = value.length;
  while (end > left && nextEnd > left && prev[end - 1] === value[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  return raw.slice(0, rawOffset(raw, left)) + value.slice(left, nextEnd).replaceAll("\n", eol) +
    raw.slice(rawOffset(raw, end));
}

type WritingProps = {
  text: string;
  onTextChange: (text: string) => void;
  onToggle: (line: number) => void;
};

export function MemoWritingSurface({ text, onTextChange, onToggle }: WritingProps) {
  const [source, setSource] = useState(false);
  const documentRef = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const lastCaret = useRef<number | null>(null);
  // Remember marker spelling, not a second copy of the draft or of the checked state.
  const upperCaseChecks = useRef(new Set<number>());
  const blocks = useMemo(() => memoBlocks(text, source), [text, source]);
  const eol = text.match(/\r?\n/)?.[0] ?? "\n";

  const focusAt = (offset: number) => {
    let pos = blocks.findIndex(block => block.to >= offset);
    if (pos < 0) pos = blocks.length - 1;
    const block = blocks[pos];
    const field = documentRef.current?.querySelectorAll("textarea")[pos];
    if (!block || !field) return;
    const caret = visibleText(text.slice(block.from, Math.min(offset, block.to))).length;
    const move = field !== document.activeElement;
    if (move) field.focus({ preventScroll: true });
    if (move || field.selectionStart !== caret) field.setSelectionRange(caret, caret);
    if (move) field.scrollIntoView?.({ block: "nearest" });
    lastCaret.current = block.from + rawOffset(text.slice(block.from, block.to), caret);
  };

  useLayoutEffect(() => {
    const root = documentRef.current;
    if (!root || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    const resize = () => {
      const scroll = root.scrollTop;
      const fields = Array.from(root.querySelectorAll("textarea"));
      fields.forEach(field => { field.style.height = "auto"; });
      const heights = fields.map(field => field.scrollHeight);
      fields.forEach((field, i) => { field.style.height = heights[i] + "px"; });
      root.scrollTop = scroll;
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(root);
    return () => observer.disconnect();
  }, [blocks]);

  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    if (caret !== null) focusAt(caret);
  }, [blocks]);

  const replace = (from: number, to: number, insert: string, caret: number) => {
    const next = text.slice(0, from) + insert + text.slice(to);
    if (text === next) { focusAt(caret); return; }
    upperCaseChecks.current.clear();
    pendingCaret.current = caret;
    onTextChange(next);
  };

  const toggle = (row: MemoBlock) => {
    if (row.checked) {
      if (row.marker.includes("[X]")) upperCaseChecks.current.add(row.index);
      else upperCaseChecks.current.delete(row.index);
    } else if (upperCaseChecks.current.delete(row.index)) {
      const mark = row.start + row.marker.indexOf("[ ]") + 1;
      onTextChange(text.slice(0, mark) + "X" + text.slice(mark + 1));
      return;
    }
    onToggle(row.index);
  };

  const addItem = () => {
    const cursor = Math.min(lastCaret.current ?? text.length, text.length);
    const newline = text.indexOf("\n", cursor);
    const end = newline < 0 ? text.length : newline - Number(text[newline - 1] === "\r");
    const start = cursor ? text.lastIndexOf("\n", cursor - 1) + 1 : 0;
    const insert = (start === end ? "" : eol) + "- [ ] ";
    replace(end, end, insert, end + insert.length);
  };

  const splitTask = (row: MemoBlock, start: number, end: number) => {
    const insert = eol + row.marker.replace(/\[[xX]\]/, "[ ]");
    replace(row.from + start, row.from + end, insert, row.from + start + insert.length);
  };

  const removeEmpty = (row: MemoBlock, pos: number) => {
    const prev = blocks[pos - 1];
    if (prev) replace(prev.to, row.to, "", prev.to);
    else replace(0, blocks[pos + 1]?.start ?? row.to, "", 0);
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>, row: MemoBlock, pos: number) => {
    if (source || event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { selectionStart: a, selectionEnd: b, value } = event.currentTarget;
    const prev = blocks[pos - 1];
    const next = blocks[pos + 1];
    if (row.marker && event.key === "Enter") {
      event.preventDefault();
      splitTask(row, a, b);
    } else if (a === b && event.key === "Backspace" && row.marker && !value.trim()) {
      event.preventDefault();
      removeEmpty(row, pos);
    } else if (a === 0 && b === 0 && event.key === "Backspace" && (row.marker || prev)) {
      event.preventDefault();
      const at = row.marker ? row.start : prev!.to;
      replace(at, row.from, "", at);
    } else if (prev && !a && !b && (event.key === "ArrowUp" || event.key === "ArrowLeft")) {
      event.preventDefault();
      focusAt(prev.to);
    } else if (next && a === value.length && a === b && (event.key === "ArrowDown" || event.key === "ArrowRight")) {
      event.preventDefault();
      focusAt(next.from);
    }
  };

  // Some virtual keyboards report deletion only as beforeinput, not Backspace.
  useLayoutEffect(() => {
    const root = documentRef.current;
    if (!root || source) return;
    const beforeInput = (e: InputEvent) => {
      if (!e.cancelable || e.isComposing || e.inputType !== "deleteContentBackward") return;
      const field = e.target;
      if (!(field instanceof HTMLTextAreaElement) || field.value.trim()) return;
      const pos = Array.from(root.querySelectorAll("textarea")).indexOf(field);
      const row = blocks[pos];
      if (!row?.marker) return;
      e.preventDefault();
      removeEmpty(row, pos);
    };
    root.addEventListener("beforeinput", beforeInput);
    return () => root.removeEventListener("beforeinput", beforeInput);
  }, [blocks, source, removeEmpty]);

  return (
    <>
      <div ref={documentRef} className="memo-writing"
        data-testid={blocks.some(row => row.marker) ? "phone-memo-checklist-interactive" : undefined}
        onClick={(e) => { if (e.target === e.currentTarget) focusAt(text.length); }}>
        {blocks.map((row, pos) => {
          const raw = text.slice(row.from, row.to);
          const title = !source && !pos && !row.marker;
          const label = source ? "备忘录原文" : row.marker ? "清单项 " + (row.index + 1) : title ? "标题" : "正文";
          return (
            <div key={row.index} className="memo-block" data-title={title || undefined} data-done={row.checked || undefined}>
              {row.marker && (
                <span className="memo-tick" data-testid={`phone-memo-check-${row.index}`}>
                  <PocketCheckbox checked={row.checked} onCheckedChange={() => toggle(row)} ariaLabel={label} />
                </span>
              )}
              <textarea
                rows={1}
                className={source ? "pk-textarea memo-field mono" : "pk-textarea memo-field"}
                data-testid={!pos ? "phone-memo-textarea" : `phone-memo-line-${row.index}`}
                aria-label={label}
                placeholder={row.marker ? "待办项" : label}
                value={visibleText(raw)}
                onKeyDown={event => onKey(event, row, pos)}
                onSelect={event => { lastCaret.current = row.from + rawOffset(raw, event.currentTarget.selectionEnd); }}
                onChange={event => {
                  const field = event.currentTarget;
                  const input = event.nativeEvent as InputEvent;
                  if (row.marker && !input.isComposing && field.selectionStart > 0 &&
                      (input.inputType === "insertLineBreak" || input.inputType === "insertParagraph") &&
                      field.value[field.selectionStart - 1] === "\n") {
                    const start = field.selectionStart - 1;
                    splitTask(row, start, start + raw.length - field.value.length + 1);
                    return;
                  }
                  const next = applyTextDelta(raw, field.value, eol);
                  if (source || raw.includes("\n") || next.includes("\n")) upperCaseChecks.current.clear();
                  if (!input.isComposing) pendingCaret.current = row.from + rawOffset(next, field.selectionStart);
                  onTextChange(text.slice(0, row.from) + next + text.slice(row.to));
                }}
              />
            </div>
          );
        })}
      </div>
      <div className="memo-format">
        <PocketButton size="sm" variant="ghost" data-testid="phone-memo-checklist-btn" onClick={addItem}>
          <ListChecks size={16} aria-hidden="true" /> 插入清单项
        </PocketButton>
        <PocketButton size="sm" variant="ghost" data-testid="phone-memo-checklist-mode-btn"
          aria-pressed={source} onClick={() => {
            pendingCaret.current = lastCaret.current ?? text.length;
            setSource(!source);
          }}>
          {source ? "返回排版" : "编辑原文"}
        </PocketButton>
      </div>
    </>
  );
}
