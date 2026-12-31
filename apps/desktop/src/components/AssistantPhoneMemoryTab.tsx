/**
 * Unified Companion Phone "记忆" Tab — Single Cohesive Memory (= Memo) App.
 *
 * Unifies user notes/checklists, preferences, project decisions, facts, and assistant
 * long-term memories into one dual-tier mobile interface:
 * - Always-visible real-time full-text search (backed by SQLite FTS5 hybrid ranking).
 * - Streamlined category filter chips (`全部 / 常驻核心 / 偏好 / 项目 / 备忘`).
 * - Instant `+ 记一条` capture with optional category, checklist mode, and Core pin.
 * - Explicit Tier-1「常驻核心」(always active, live token budget meter + 1-tap unpin)
 *   and Tier-2「按需召回」sections.
 * - 100% Pocket UI primitives, zero Emoji, Light/Dark consistent, 0 clipping / 0 occlusion.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookHeart,
  Brain,
  CheckSquare,
  Pin,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CATEGORY_ORDER,
  UNIFIED_MEMORY_PHONE_FILTERS,
  matchesUnifiedMemoryFilter,
  type UnifiedMemoryCategory,
  type UnifiedMemoryFilterId,
  type UnifiedMemoryItem,
} from "@herdr-pocket/protocol";
import { assistantMemoryStore, loadAssistantMemories } from "../lib/assistant";
import { loadPhoneMemos, phoneMemoStore } from "../lib/phoneMemoStore";
import { settingsStore } from "../lib/store";
import {
  createUnifiedMemory,
  deleteUnifiedMemory,
  loadUnifiedMemories,
  projectLocalUnifiedMemories,
  searchUnifiedMemories,
  unifiedMemoryStore,
  updateUnifiedMemory,
} from "../lib/unifiedMemoryClient";
import { PhoneMemoryCard } from "./PhoneMemoryCard";
import { PocketButton, PocketIconButton, useToast } from "./PocketUI";
import "../styles/phone-memory-os.css";

const SEARCH_DEBOUNCE_MS = 140;

export interface AssistantPhoneMemoryTabProps {
  assistantId: string;
  assistantName: string;
  generationUid?: string;
  onRegisterBackHandler?: (fn: (() => boolean) | null) => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onEditingModeChange?: (editing: boolean) => void;
}

export const AssistantPhoneMemoryTab = memo(function AssistantPhoneMemoryTab({
  assistantId,
  assistantName,
  generationUid,
  onRegisterBackHandler,
  onOpenAdvancedMemories,
}: AssistantPhoneMemoryTabProps) {
  const toast = useToast();
  const isMain = assistantId === "main";
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const memoState = phoneMemoStore.use((s) => s);
  const memState = assistantMemoryStore.use((s) => s);
  const uniState = unifiedMemoryStore.use((s) => s);

  const [filter, setFilter] = useState<UnifiedMemoryFilterId>("all");
  const [query, setQuery] = useState("");
  const [captureText, setCaptureText] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  const [captureCategory, setCaptureCategory] = useState<UnifiedMemoryCategory>("memo");
  const [capturePinned, setCapturePinned] = useState(false);
  const [checklistMode, setChecklistMode] = useState(false);
  const [savingCapture, setSavingCapture] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const captureInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void loadUnifiedMemories(assistantId);
    void loadPhoneMemos(assistantId, { generationUid: isMain ? null : generationUid ?? null });
    if (isMain && server) {
      void loadAssistantMemories().catch(() => undefined);
    }
  }, [assistantId, generationUid, isMain, server, deviceId]);

  // Live bidirectional sync: when assistant tools or another device bump memory/memo revision via WS, reload unified view.
  useEffect(() => {
    const latestRemoteRev = memState.activeRevision + memoState.revision;
    if (latestRemoteRev > 0 && latestRemoteRev > uniState.revision && uniState.serverBacked) {
      void loadUnifiedMemories(assistantId);
    }
  }, [assistantId, memState.activeRevision, memoState.revision, uniState.revision, uniState.serverBacked]);

  useEffect(() => {
    onRegisterBackHandler?.(null);
  }, [onRegisterBackHandler]);

  // Debounced live full-text FTS5 search against relay when connected.
  useEffect(() => {
    const clean = query.trim();
    if (!clean) {
      void searchUnifiedMemories(assistantId, "");
      return;
    }
    const timer = window.setTimeout(() => {
      void searchUnifiedMemories(assistantId, clean, filter);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [assistantId, query, filter]);

  const currentScopeKey = `${server ?? ""}|${deviceId ?? ""}|${assistantId}`;
  const useServerItems = uniState.serverBacked && uniState.scopeKey === currentScopeKey;

  const localProjected = useMemo(
    () => projectLocalUnifiedMemories(memState.nodes, memoState.memos, assistantId, query),
    [memState.nodes, memoState.memos, assistantId, query],
  );

  const coreBudget = useServerItems ? uniState.coreBudget : localProjected.coreBudget;
  const cleanQuery = query.trim();

  const visibleItems = useMemo<UnifiedMemoryItem[]>(() => {
    if (useServerItems) {
      const base =
        cleanQuery && uniState.searchQuery === cleanQuery && uniState.searchHits !== null
          ? uniState.searchHits
          : uniState.items;
      return base.filter((it) => matchesUnifiedMemoryFilter(it, filter));
    }
    return localProjected.items.filter((it) => matchesUnifiedMemoryFilter(it, filter));
  }, [useServerItems, uniState.items, uniState.searchHits, uniState.searchQuery, cleanQuery, filter, localProjected.items]);

  const coreItems = useMemo(
    () => visibleItems.filter((it) => it.tier === "core"),
    [visibleItems],
  );
  const recallItems = useMemo(
    () => visibleItems.filter((it) => it.tier !== "core"),
    [visibleItems],
  );

  const showCoreSection =
    filter === "all" || filter === "core" || coreItems.length > 0;
  const showRecallSection =
    filter !== "core" || recallItems.length > 0;

  const handleOpenComposer = () => {
    setComposerOpen((prev) => !prev);
    window.requestAnimationFrame(() => captureInputRef.current?.focus());
  };

  const handleQuickCapture = async () => {
    const trimmed = captureText.trim();
    if (!trimmed || savingCapture) return;
    const formatted = checklistMode
      ? trimmed
          .split("\n")
          .map((l) => (l.trim() ? (/^\s*[-*]\s+\[[ xX]\]/.test(l) ? l : `- [ ] ${l.trim()}`) : ""))
          .filter(Boolean)
          .join("\n")
      : trimmed;
    setSavingCapture(true);
    try {
      const effectivePinned = capturePinned || captureCategory === "core";
      const res = await createUnifiedMemory(assistantId, {
        content: formatted,
        category: captureCategory,
        pinned: effectivePinned,
        origin: "manual",
        aiReferenceEnabled: true,
        generationUid: isMain ? null : generationUid ?? null,
      });
      setCaptureText("");
      setCapturePinned(false);
      setComposerOpen(false);
      if (res.action === "MERGE") {
        toast("已与同主题记忆自动合并");
      } else if (res.action === "UPDATE") {
        toast("已更新同主题记忆");
      } else if (res.action === "NOOP") {
        toast("已有相同记忆，未重复创建");
      } else {
        toast(effectivePinned ? "已记入常驻核心" : "已记入记忆");
      }
    } catch {
      toast("保存失败，请稍后重试", true);
    } finally {
      setSavingCapture(false);
    }
  };

  const handleTogglePin = async (item: UnifiedMemoryItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await updateUnifiedMemory(assistantId, item, { pinned: !item.pinned });
      toast(item.pinned ? "已移至按需召回" : "已置顶到常驻核心");
    } catch {
      toast("更新失败，请稍后重试", true);
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (
    item: UnifiedMemoryItem,
    patch: { content: string; category: UnifiedMemoryCategory; pinned: boolean },
  ): Promise<boolean> => {
    setBusyId(item.id);
    try {
      await updateUnifiedMemory(assistantId, item, {
        content: patch.content,
        category: patch.category,
        pinned: patch.pinned,
        evolutionReason: "用户手动编辑",
      });
      toast("已保存记忆更新");
      return true;
    } catch {
      toast("保存失败，请稍后重试", true);
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleChecklist = async (item: UnifiedMemoryItem, nextContent: string) => {
    try {
      await updateUnifiedMemory(assistantId, item, { content: nextContent });
    } catch {
      toast("更新清单失败，请稍后重试", true);
    }
  };

  const handleDelete = async (item: UnifiedMemoryItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await deleteUnifiedMemory(assistantId, item);
      toast("已删除这条记忆");
    } catch {
      toast("删除失败，请稍后重试", true);
    } finally {
      setBusyId(null);
    }
  };

  const budgetWarnLevel =
    coreBudget.overflowCount > 0
      ? "is-over"
      : coreBudget.usagePct >= 80
        ? "is-warn"
        : "is-ok";

  return (
    <section className="ap-page pmo-page" data-testid="phone-memory-tab" aria-label="记忆">
      <header className="pmo-head">
        <div className="pmo-title-row">
          <div className="pmo-title-cluster">
            <h2 className="pmo-title">记忆</h2>
            <span className="pmo-count-pill mono" data-testid="phone-memory-total-count">
              {visibleItems.length}
            </span>
          </div>
          <div className="pmo-head-actions">
            <PocketButton
              size="sm"
              variant="soft"
              className="pmo-new-btn"
              aria-expanded={composerOpen}
              data-testid="phone-memory-new-btn"
              onClick={handleOpenComposer}
            >
              <Plus size={13} aria-hidden="true" />
              <span>记一条</span>
            </PocketButton>
          </div>
        </div>

        <div className="pmo-search-row">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            className="pmo-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="全文检索偏好、项目、人脉与备忘…"
            aria-label="搜索记忆内容"
            data-testid="phone-memory-search-input"
          />
          {cleanQuery ? (
            <button
              type="button"
              className="pmo-clear-btn"
              aria-label="清空搜索"
              data-testid="phone-memory-search-clear"
              onClick={() => setQuery("")}
            >
              <X size={12} />
            </button>
          ) : null}
        </div>

        <div className="pmo-capture-box">
          <input
            ref={captureInputRef}
            type="text"
            className="pmo-capture-input"
            value={captureText}
            onChange={(e) => setCaptureText(e.target.value)}
            placeholder={
              checklistMode
                ? "输入清单项，回车直接记入记忆…"
                : `记一条想法、偏好或规则，${assistantName}实时共享…`
            }
            aria-label="快速记一条记忆"
            data-testid="phone-memory-quick-input"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleQuickCapture();
              }
            }}
          />
          <PocketIconButton
            size="sm"
            active={checklistMode}
            tooltip={checklistMode ? "关闭清单模式" : "切换清单模式"}
            data-testid="phone-memory-checklist-toggle"
            onClick={() => setChecklistMode((v) => !v)}
          >
            <CheckSquare size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            aria-label="保存记忆"
            disabled={!captureText.trim() || savingCapture}
            data-testid="phone-memory-quick-save"
            onClick={() => void handleQuickCapture()}
          >
            <Plus size={15} />
          </PocketIconButton>
        </div>

        {composerOpen ? (
          <div className="pmo-composer-opts" data-testid="phone-memory-composer-options">
            <div className="pmo-composer-cats" role="group" aria-label="新建记忆分类">
              {UNIFIED_MEMORY_CATEGORY_ORDER.map((catId) => (
                <PocketButton
                  key={catId}
                  size="sm"
                  variant="ghost"
                  className="pmo-cat-pick"
                  aria-pressed={captureCategory === catId}
                  data-testid={`phone-memory-create-cat-${catId}`}
                  onClick={() => {
                    setCaptureCategory(catId);
                    if (catId === "core") setCapturePinned(true);
                  }}
                >
                  {UNIFIED_MEMORY_CATEGORY_META[catId].shortLabel}
                </PocketButton>
              ))}
            </div>
            <PocketButton
              size="sm"
              variant="ghost"
              className={`pmo-mini-btn pmo-composer-pin${capturePinned ? " is-active-pin" : ""}`}
              aria-pressed={capturePinned}
              data-testid="phone-memory-create-pin-toggle"
              onClick={() => setCapturePinned((v) => !v)}
            >
              <Pin size={11} />
              <span>{capturePinned ? "常驻" : "置顶"}</span>
            </PocketButton>
          </div>
        ) : null}

        <nav className="pmo-filters" aria-label="记忆分类筛选">
          {UNIFIED_MEMORY_PHONE_FILTERS.map(([id, label]) => (
            <PocketButton
              key={id}
              size="sm"
              variant="ghost"
              className="pmo-filter-pill"
              aria-pressed={filter === id}
              data-testid={`phone-memory-filter-${id}`}
              onClick={() => setFilter(id)}
            >
              {label}
            </PocketButton>
          ))}
        </nav>
      </header>

      <div className="pmo-scroll" data-testid="phone-memory-list">
        {visibleItems.length === 0 ? (
          <div className="ap-empty" data-testid="phone-memory-empty">
            <BookHeart size={26} strokeWidth={1.6} aria-hidden="true" />
            <strong>{cleanQuery ? "没有找到匹配的记忆" : "你与助理共享同一套记忆"}</strong>
            <p>
              {cleanQuery
                ? "试试换个关键词，或切到「全部」查看。"
                : "记在这里的偏好、项目决策与随手备忘，都会自动整理并在对话中按需生效。"}
            </p>
          </div>
        ) : (
          <>
            {showCoreSection ? (
              <section className="pmo-section" data-testid="phone-memory-core-section" aria-label="常驻核心">
                <div className="pmo-section-head">
                  <div className="pmo-section-title">
                    <Pin size={12} strokeWidth={2} aria-hidden="true" />
                    <span>常驻核心</span>
                    <span className="pmo-section-sub">始终生效</span>
                  </div>
                  <span
                    className={`pmo-budget-pill mono ${budgetWarnLevel}`}
                    data-testid="phone-memory-core-budget"
                    title="常驻核心记忆受上下文预算保护，防止挤占对话空间"
                  >
                    {coreBudget.usedTokens} / {coreBudget.budgetTokens} tok
                  </span>
                </div>
                <div className="pmo-budget-track" aria-hidden="true">
                  <div
                    className={`pmo-budget-fill ${budgetWarnLevel}`}
                    style={{ width: `${Math.min(100, Math.max(coreBudget.coreCount > 0 ? 4 : 0, coreBudget.usagePct))}%` }}
                  />
                </div>
                {coreItems.length === 0 ? (
                  <p className="pmo-section-hint" data-testid="phone-memory-core-empty">
                    将重要规则或习惯置顶，每次对话会自动生效。
                  </p>
                ) : (
                  <div className="pmo-section-cards">
                    {coreItems.map((item) => (
                      <PhoneMemoryCard
                        key={item.id}
                        item={item}
                        busy={busyId === item.id}
                        onTogglePin={(it) => void handleTogglePin(it)}
                        onSaveEdit={handleSaveEdit}
                        onDelete={(it) => void handleDelete(it)}
                        onToggleChecklist={(it, next) => void handleToggleChecklist(it, next)}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {showRecallSection && recallItems.length > 0 ? (
              <section className="pmo-section" data-testid="phone-memory-recall-section" aria-label="按需召回">
                <div className="pmo-section-head">
                  <div className="pmo-section-title">
                    <Sparkles size={12} strokeWidth={2} aria-hidden="true" />
                    <span>{cleanQuery ? "检索召回" : "按需召回"}</span>
                    <span className="pmo-section-count mono">{recallItems.length}</span>
                  </div>
                  {cleanQuery ? (
                    <span className="pmo-fts-badge mono" data-testid="phone-memory-fts-badge">
                      FTS5 混合排序
                    </span>
                  ) : null}
                </div>
                <div className="pmo-section-cards">
                  {recallItems.map((item) => (
                    <PhoneMemoryCard
                      key={item.id}
                      item={item}
                      busy={busyId === item.id}
                      onTogglePin={(it) => void handleTogglePin(it)}
                      onSaveEdit={handleSaveEdit}
                      onDelete={(it) => void handleDelete(it)}
                      onToggleChecklist={(it, next) => void handleToggleChecklist(it, next)}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}

        {onOpenAdvancedMemories ? (
          <div className="pmo-graph-entry">
            <PocketButton
              size="sm"
              variant="soft"
              className="pmo-graph-btn"
              data-testid="phone-memory-open-graph-btn"
              onClick={() => onOpenAdvancedMemories({ assistantId, assistantName })}
            >
              <Brain size={13} aria-hidden="true" />
              <span>打开记忆关联图谱</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </PocketButton>
          </div>
        ) : null}
      </div>
    </section>
  );
});
