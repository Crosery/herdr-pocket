/**
 * Unified Memory Card for the Companion Phone "记忆" Tab.
 *
 * Every memory (manual note, preference, project decision, fact, or assistant-captured insight)
 * shares one clean phone-grade card anatomy built strictly from Pocket primitives:
 * - Restrained Lucide category icon + soft category badge
 * - Origin label ("手动" / "自动") + recall count & updated timestamp
 * - Interactive checklist (`PocketCheckbox`) or clean excerpt
 * - 1-tap Pin/Unpin (Tier-1 Core <-> Tier-2 Recall), Inline Edit (`PocketTextarea`), Delete
 */
import { memo, useEffect, useState } from "react";
import {
  Check,
  FolderKanban,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  SlidersHorizontal,
  Sparkles,
  StickyNote,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CATEGORY_ORDER,
  toggleMemoChecklistLine,
  type UnifiedMemoryCategory,
  type UnifiedMemoryItem,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketCheckbox, PocketTextarea } from "./PocketUI";

export interface PhoneMemoryCardProps {
  item: UnifiedMemoryItem;
  busy?: boolean;
  onTogglePin: (item: UnifiedMemoryItem) => void;
  onSaveEdit: (
    item: UnifiedMemoryItem,
    patch: { content: string; category: UnifiedMemoryCategory; pinned: boolean },
  ) => Promise<boolean> | boolean;
  onDelete: (item: UnifiedMemoryItem) => void;
  onToggleChecklist?: (item: UnifiedMemoryItem, nextContent: string) => void;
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

function CategoryIcon({ category }: { category: UnifiedMemoryCategory }) {
  switch (category) {
    case "core":
      return <Pin size={11} strokeWidth={2} aria-hidden="true" />;
    case "preference":
      return <SlidersHorizontal size={11} strokeWidth={2} aria-hidden="true" />;
    case "project":
      return <FolderKanban size={11} strokeWidth={2} aria-hidden="true" />;
    case "fact":
      return <UserRound size={11} strokeWidth={2} aria-hidden="true" />;
    case "memo":
    default:
      return <StickyNote size={11} strokeWidth={2} aria-hidden="true" />;
  }
}

export const PhoneMemoryCard = memo(function PhoneMemoryCard({
  item,
  busy = false,
  onTogglePin,
  onSaveEdit,
  onDelete,
  onToggleChecklist,
}: PhoneMemoryCardProps) {
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState(item.content);
  const [draftCategory, setDraftCategory] = useState<UnifiedMemoryCategory>(item.category);
  const [draftPinned, setDraftPinned] = useState(item.pinned);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editing) {
      setDraftContent(item.content);
      setDraftCategory(item.category);
      setDraftPinned(item.pinned);
    }
  }, [editing, item.content, item.category, item.pinned]);

  const catMeta = UNIFIED_MEMORY_CATEGORY_META[item.category];
  const checklist = parseChecklistLines(item.content);
  const showBodyExcerpt =
    checklist.length === 0 &&
    Boolean(item.excerpt) &&
    item.excerpt.trim() !== item.title.trim();

  const handleSave = async () => {
    const trimmed = draftContent.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const ok = await onSaveEdit(item, {
        content: trimmed,
        category: draftCategory,
        pinned: draftPinned,
      });
      if (ok) setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <article
      className={`pmo-card is-cat-${item.category}${item.tier === "core" ? " is-core" : ""}${editing ? " is-editing" : ""}`}
      data-testid={`phone-memory-card-${item.id}`}
      data-memory-tier={item.tier}
      data-memory-category={item.category}
      data-memory-origin={item.origin}
    >
      <div className="pmo-card-head">
        <span className={`pmo-cat-badge is-${item.category}`}>
          <CategoryIcon category={item.category} />
          <span>{catMeta.shortLabel}</span>
        </span>
        <span
          className={`pmo-origin-badge is-${item.origin}`}
          data-testid="phone-memory-origin-badge"
          title={item.origin === "manual" ? "手动记录" : "助理自动沉淀"}
        >
          {item.origin === "manual" ? (
            <PenLine size={10} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Sparkles size={10} strokeWidth={2} aria-hidden="true" />
          )}
          <span>{item.origin === "manual" ? "手动" : "自动"}</span>
        </span>
        <span className="pmo-meta-right mono">
          {item.recallCount > 0 ? (
            <span className="pmo-recall-stat" data-testid="phone-memory-recall-count">
              召回 {item.recallCount}
            </span>
          ) : null}
          <time className="pmo-time">{fmtCompactTime(item.updatedAt)}</time>
        </span>
      </div>

      {editing ? (
        <div className="pmo-inline-editor" data-testid={`phone-memory-editor-${item.id}`}>
          <PocketTextarea
            className="pmo-edit-textarea"
            rows={3}
            value={draftContent}
            aria-label="编辑记忆内容"
            data-testid={`phone-memory-edit-input-${item.id}`}
            onChange={(e) => setDraftContent(e.target.value)}
          />
          <div className="pmo-edit-cats" role="group" aria-label="选择记忆分类">
            {UNIFIED_MEMORY_CATEGORY_ORDER.map((catId) => (
              <PocketButton
                key={catId}
                size="sm"
                variant="ghost"
                className="pmo-cat-pick"
                aria-pressed={draftCategory === catId}
                data-testid={`phone-memory-edit-cat-${catId}`}
                onClick={() => setDraftCategory(catId)}
              >
                {UNIFIED_MEMORY_CATEGORY_META[catId].shortLabel}
              </PocketButton>
            ))}
          </div>
          <div className="pmo-edit-actions">
            <PocketButton
              size="sm"
              variant="ghost"
              className={`pmo-mini-btn${draftPinned ? " is-active-pin" : ""}`}
              aria-pressed={draftPinned}
              data-testid={`phone-memory-edit-pin-${item.id}`}
              onClick={() => setDraftPinned((v) => !v)}
            >
              {draftPinned ? <PinOff size={12} /> : <Pin size={12} />}
              <span>{draftPinned ? "已置顶核心" : "置顶为核心"}</span>
            </PocketButton>
            <div className="pmo-edit-submit-group">
              <PocketButton
                size="sm"
                variant="ghost"
                className="pmo-mini-btn"
                data-testid={`phone-memory-edit-cancel-${item.id}`}
                onClick={() => setEditing(false)}
              >
                <X size={12} />
                <span>取消</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                className="pmo-mini-save-btn"
                disabled={!draftContent.trim() || saving}
                data-testid={`phone-memory-edit-save-${item.id}`}
                onClick={() => void handleSave()}
              >
                <Check size={12} />
                <span>保存</span>
              </PocketButton>
            </div>
          </div>
        </div>
      ) : (
        <>
          <strong className="pmo-card-title">{item.title}</strong>

          {checklist.length > 0 ? (
            <div className="pmo-checklist">
              {checklist.slice(0, 5).map((row) => (
                <div key={row.lineIdx} className="pmo-check-row">
                  <PocketCheckbox
                    checked={row.checked}
                    ariaLabel={row.text}
                    onCheckedChange={() => {
                      const next = toggleMemoChecklistLine(item.content, row.lineIdx);
                      if (next !== item.content) onToggleChecklist?.(item, next);
                    }}
                  />
                  <span className={row.checked ? "is-done" : ""}>{row.text}</span>
                </div>
              ))}
            </div>
          ) : showBodyExcerpt ? (
            <p className="pmo-card-excerpt">{item.excerpt}</p>
          ) : null}

          {item.coreBudgetOverflow ? (
            <div className="pmo-overflow-note">核心预算已满，当前按需召回</div>
          ) : null}

          <div className="pmo-card-foot">
            <span className="pmo-tok-hint mono" title="估算上下文占用">
              {item.tokenEstimate} tok
            </span>
            <div className="pmo-card-actions">
              <PocketButton
                size="sm"
                variant="ghost"
                className={`pmo-mini-btn${item.pinned ? " is-active-pin" : ""}`}
                disabled={busy}
                aria-label={item.pinned ? "取消置顶" : "置顶到常驻核心"}
                data-testid={`phone-memory-pin-${item.id}`}
                onClick={() => onTogglePin(item)}
              >
                {item.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                <span>{item.pinned ? "取消置顶" : "置顶"}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                className="pmo-mini-btn"
                disabled={busy}
                aria-label="编辑记忆"
                data-testid={`phone-memory-edit-${item.id}`}
                onClick={() => setEditing(true)}
              >
                <Pencil size={12} />
                <span>编辑</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                className="pmo-mini-btn is-danger"
                disabled={busy}
                aria-label="删除记忆"
                data-testid={`phone-memory-delete-${item.id}`}
                onClick={() => onDelete(item)}
              >
                <Trash2 size={12} />
                <span>删除</span>
              </PocketButton>
            </div>
          </div>
        </>
      )}
    </article>
  );
});
