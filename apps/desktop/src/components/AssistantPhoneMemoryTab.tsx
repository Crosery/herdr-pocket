/**
 * Unified Companion Phone "记忆" App — merges Memo ("随手记/清单") + Long-Term Memory
 * ("常驻规则 / 自动记住") into ONE cohesive smartphone app inside the phone OS.
 *
 * - Top instant capture bar: Enter to save immediately, 1-click checklist toggle (`- [ ]`).
 * - 4 filter pills: 全部 · 常驻规则 · 随手记 · 自动记住.
 * - Preserves full memo editor, version history, offline draft & trash safety by opening
 *   `AssistantPhoneMemoTab` cleanly in-place when editing/managing memos.
 * - Footer button "打开记忆关联图谱" opens the full memory graph in a centered `PocketModal`.
 */
import { memo, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  BookHeart,
  Brain,
  CheckSquare,
  ListChecks,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  deriveMemoTitleAndExcerpt,
  toggleMemoChecklistLine,
  type AssistantMemoRecord,
  type AssistantMemoryNode,
} from "@herdr-pocket/protocol";
import {
  assistantMemoryStore,
  deleteAssistantMemory,
  loadAssistantMemories,
  updateAssistantMemory,
} from "../lib/assistant";
import {
  createPhoneMemo,
  loadPhoneMemos,
  phoneMemoStore,
  updatePhoneMemo,
} from "../lib/phoneMemoStore";
import { settingsStore } from "../lib/store";
import { AssistantPhoneMemoTab } from "./AssistantPhoneMemoTab";
import { PocketButton, PocketCheckbox, PocketIconButton, useToast } from "./PocketUI";
import "../styles/phone-memory-os.css";

type UnifiedMemoryFilter = "all" | "preference" | "note" | "fact";

const MEMORY_FILTERS: ReadonlyArray<readonly [UnifiedMemoryFilter, string]> = [
  ["all", "全部"],
  ["preference", "常驻规则"],
  ["note", "随手记"],
  ["fact", "自动记住"],
];

interface UnifiedItem {
  id: string;
  kind: "note" | "preference" | "fact";
  title: string;
  excerpt: string;
  pinned: boolean;
  aiVisible: boolean;
  updatedAt: number;
  memo?: AssistantMemoRecord;
  node?: AssistantMemoryNode;
}

function fmtCompactTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function parseChecklistLines(content: string): Array<{ lineIdx: number; checked: boolean; text: string }> {
  const lines = content.split("\n");
  const out: Array<{ lineIdx: number; checked: boolean; text: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i]!.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (m) {
      out.push({ lineIdx: i, checked: m[1]!.toLowerCase() === "x", text: m[2]!.trim() });
    }
  }
  return out;
}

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
  onEditingModeChange,
}: AssistantPhoneMemoryTabProps) {
  const toast = useToast();
  const isMain = assistantId === "main";
  const server = settingsStore.use((s) => s.server);
  const memoState = phoneMemoStore.use((s) => s);
  const memState = assistantMemoryStore.use((s) => s);

  const [filter, setFilter] = useState<UnifiedMemoryFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [captureText, setCaptureText] = useState("");
  const [checklistMode, setChecklistMode] = useState(false);
  const [savingCapture, setSavingCapture] = useState(false);
  const [memoSubView, setMemoSubView] = useState<boolean>(false);

  useEffect(() => {
    void loadPhoneMemos(assistantId, { generationUid: assistantId === "main" ? null : generationUid ?? null });
    if (isMain && server) {
      void loadAssistantMemories().catch(() => undefined);
    }
  }, [assistantId, generationUid, isMain, server]);

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    if (memoSubView) return;
    onRegisterBackHandler(null);
  }, [memoSubView, onRegisterBackHandler]);

  const activeMemos = useMemo(
    () =>
      memoState.memos.filter(
        (m) => m.assistantId === assistantId && m.deletedAt == null,
      ),
    [memoState.memos, assistantId],
  );

  const activeNodes = useMemo(
    () => (isMain ? memState.nodes.filter((n) => n.validity !== "historical") : []),
    [isMain, memState.nodes],
  );

  const unified = useMemo<UnifiedItem[]>(() => {
    const list: UnifiedItem[] = [];
    for (const memo of activeMemos) {
      const derived = deriveMemoTitleAndExcerpt(memo.content);
      list.push({
        id: `memo:${memo.id}`,
        kind: "note",
        title: derived.title || "随手记",
        excerpt: derived.excerpt || memo.content.trim(),
        pinned: memo.pinned,
        aiVisible: memo.aiReferenceEnabled,
        updatedAt: memo.updatedAt,
        memo,
      });
    }
    for (const node of activeNodes) {
      const isPref = Boolean(node.pinned || node.authority === "owner");
      const firstLine = (node.summary || node.fact || "长期记忆").split("\n")[0]!.trim();
      list.push({
        id: `mem:${node.id}`,
        kind: isPref ? "preference" : "fact",
        title: firstLine || "长期记忆",
        excerpt: node.fact || node.summary || "",
        pinned: Boolean(node.pinned),
        aiVisible: true,
        updatedAt: node.updatedAt || node.createdAt,
        node,
      });
    }
    return list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }, [activeMemos, activeNodes]);

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return unified.filter((item) => {
      if (filter !== "all" && item.kind !== filter) return false;
      if (!terms.length) return true;
      const hay = `${item.title} ${item.excerpt}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [unified, filter, query]);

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
      const res = await createPhoneMemo(assistantId, {
        content: formatted,
        pinned: false,
        aiReferenceEnabled: true,
        generationUid: assistantId === "main" ? null : generationUid ?? null,
      });
      if (res.ok) {
        setCaptureText("");
        toast("已记入记忆");
      } else {
        toast(res.error || "保存失败，请稍后重试", true);
      }
    } finally {
      setSavingCapture(false);
    }
  };

  const handleToggleChecklist = async (memo: AssistantMemoRecord, lineIdx: number) => {
    const nextContent = toggleMemoChecklistLine(memo.content, lineIdx);
    if (nextContent === memo.content) return;
    await updatePhoneMemo(assistantId, memo.id, {
      content: nextContent,
      expectedVersion: memo.version,
      generationUid: assistantId === "main" ? null : generationUid ?? null,
    });
  };

  const handleTogglePinNode = async (node: AssistantMemoryNode) => {
    try {
      await updateAssistantMemory(node.id, { pinned: !node.pinned });
      toast(node.pinned ? "已取消常驻" : "已设为常驻规则");
    } catch {
      toast("更新失败，请稍后重试", true);
    }
  };

  const handleDeleteNode = async (node: AssistantMemoryNode) => {
    try {
      await deleteAssistantMemory(node.id);
      toast("已移除这条记忆");
    } catch {
      toast("移除失败，请稍后重试", true);
    }
  };

  if (memoSubView) {
    return (
      <div className="pmo-sub-wrap" data-testid="phone-memory-editor-subview">
        <div className="ap-page-head">
          <PocketIconButton
            size="sm"
            aria-label="返回记忆"
            data-testid="phone-memory-editor-back"
            onClick={() => {
              onEditingModeChange?.(false);
              setMemoSubView(false);
            }}
          >
            <ArrowLeft size={16} />
          </PocketIconButton>
          <strong className="truncate">随手记管理</strong>
        </div>
        <div className="pmo-sub-body">
          <AssistantPhoneMemoTab
            assistantId={assistantId}
            assistantName={assistantName}
            generationUid={generationUid}
            onRegisterBackHandler={onRegisterBackHandler}
            onOpenAdvancedMemories={onOpenAdvancedMemories}
            onEditingModeChange={onEditingModeChange}
          />
        </div>
      </div>
    );
  }

  return (
    <section className="ap-page pmo-page" data-testid="phone-memory-tab" aria-label="记忆">
      <header className="pmo-head">
        <div className="pmo-title-row">
          <h2 className="pmo-title">记忆</h2>
          <div className="pmo-head-actions">
            <span className="pmo-auto-pill" data-testid="phone-memory-auto-pill">
              <Sparkles size={11} aria-hidden="true" />
              <span>自动沉淀</span>
            </span>
            <PocketIconButton
              size="sm"
              aria-label="搜索记忆"
              active={searchOpen}
              data-testid="phone-memory-search-toggle"
              onClick={() => {
                setSearchOpen((v) => !v);
                if (searchOpen) setQuery("");
              }}
            >
              <Search size={14} />
            </PocketIconButton>
            <PocketIconButton
              size="sm"
              aria-label="完整随手记与回收站"
              tooltip="管理随手记与回收站"
              data-testid="phone-memory-manage-memos-btn"
              onClick={() => setMemoSubView(true)}
            >
              <ListChecks size={14} />
            </PocketIconButton>
          </div>
        </div>

        <div className="pmo-capture-box">
          <input
            type="text"
            className="pmo-capture-input"
            value={captureText}
            onChange={(e) => setCaptureText(e.target.value)}
            placeholder={
              checklistMode
                ? "输入待办项，回车生成勾选清单…"
                : `记一条备忘，或告诉${assistantName}要记住的规矩…`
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

        {searchOpen ? (
          <div className="pmo-search-row">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              className="pmo-search-input"
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索随手记、偏好与自动记忆…"
              aria-label="搜索记忆内容"
              data-testid="phone-memory-search-input"
            />
            {query ? (
              <button
                type="button"
                className="pmo-clear-btn"
                aria-label="清空"
                onClick={() => setQuery("")}
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
        ) : null}

        <nav className="pmo-filters" aria-label="记忆分类筛选">
          {MEMORY_FILTERS.map(([id, label]) => (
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
        {filtered.length === 0 ? (
          <div className="ap-empty" data-testid="phone-memory-empty">
            <BookHeart size={26} strokeWidth={1.6} aria-hidden="true" />
            <strong>{query.trim() ? "没有匹配的记忆" : "这里记录你与助理的共同记忆"}</strong>
            <p>
              {query.trim()
                ? "试试换个关键词，或切到「全部」查看。"
                : "在上方直接写随手记、待办清单或常驻规矩，小羊会自动记住并配合你。"}
            </p>
          </div>
        ) : (
          filtered.map((item) => {
            const checklist = item.memo ? parseChecklistLines(item.memo.content) : [];
            const kindLabel =
              item.kind === "preference"
                ? "常驻规则"
                : item.kind === "note"
                  ? "随手记"
                  : "自动记住";
            return (
              <article
                key={item.id}
                className={`pmo-card is-kind-${item.kind}`}
                data-testid={`phone-memory-card-${item.kind}`}
              >
                <div className="pmo-card-head">
                  <span className={`pmo-kind-badge is-${item.kind}`}>{kindLabel}</span>
                  {item.aiVisible ? (
                    <span className="pmo-ai-flag" title="助理在回复时会参考这条记忆">
                      <Brain size={11} aria-hidden="true" />
                      <span>可参考</span>
                    </span>
                  ) : null}
                  <time className="pmo-time mono">{fmtCompactTime(item.updatedAt)}</time>
                </div>

                <strong className="pmo-card-title">{item.title}</strong>

                {checklist.length > 0 && item.memo ? (
                  <div className="pmo-checklist">
                    {checklist.slice(0, 4).map((row) => (
                      <div key={row.lineIdx} className="pmo-check-row">
                        <PocketCheckbox
                          checked={row.checked}
                          ariaLabel={row.text}
                          onCheckedChange={() => void handleToggleChecklist(item.memo!, row.lineIdx)}
                        />
                        <span className={row.checked ? "is-done" : ""}>{row.text}</span>
                      </div>
                    ))}
                  </div>
                ) : item.excerpt && item.excerpt !== item.title ? (
                  <p className="pmo-card-excerpt">{item.excerpt}</p>
                ) : null}

                <div className="pmo-card-foot">
                  {item.memo ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      className="pmo-mini-btn"
                      onClick={() => setMemoSubView(true)}
                    >
                      <span>编辑随手记</span>
                    </PocketButton>
                  ) : item.node ? (
                    <>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        className="pmo-mini-btn"
                        onClick={() => void handleTogglePinNode(item.node!)}
                      >
                        {item.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                        <span>{item.pinned ? "取消常驻" : "设为常驻"}</span>
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        className="pmo-mini-btn"
                        onClick={() => void handleDeleteNode(item.node!)}
                      >
                        <Trash2 size={12} />
                        <span>删除</span>
                      </PocketButton>
                    </>
                  ) : null}
                </div>
              </article>
            );
          })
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
