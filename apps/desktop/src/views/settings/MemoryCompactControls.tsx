/**
 * Compact first-screen-first controls for full-page Assistant Memory management:
 *  - `MemoryInlineCreateForm`: single unified in-place create form expanded on "+ 新建"
 *  - `MemoryCompactOverview`: single collapsed 1-line summary bar expanding into real
 *    hit-rate metrics, a single deduplicated filter set, categories, sort, and maintenance.
 */
import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { ArrowUpRight, ChevronDown, Pencil, Pin, PinOff, Plus, Trash2, X } from "lucide-react";
import {
  ASSISTANT_MEMORY_LIMITS,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryNode,
  type AssistantMemoryTemporalKind,
} from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  PocketTextarea,
} from "../../components/PocketUI";
import {
  MEMORY_CATEGORY_PRESETS,
  classifyMemoryHitBucket,
  formatMemoryHitRateBadge,
  formatMemoryUsagePair,
  normalizeMemoryHitCount,
  stripMemoryMarkdownNoise,
  type MemoryFilterKey,
  type MemorySortKey,
} from "../../lib/assistantMemoryGraph";
import {
  MemoryInlineEditor,
  MemoryStudioCategoryBar,
  inferQuickMemoryCategory,
  type MemoryStudioBucket,
} from "./AssistantMemoryStudio";

/** Width threshold below which full-page Memory switches from 2-column master-detail to a unified single-column card list. */
export const MEMORY_SINGLE_COLUMN_MAX_WIDTH_PX = 720;

/** Tracks whether the full-page Memory pane should render as a unified single-column card list (zero stacked duplicate detail card). */
export function useCompactSingleColumn(rootRef: RefObject<HTMLDivElement | null>, disabled: boolean): boolean {
  const [compact, setCompact] = useState<boolean>(() => {
    if (disabled || typeof window === "undefined") return false;
    return window.innerWidth <= MEMORY_SINGLE_COLUMN_MAX_WIDTH_PX;
  });

  useEffect(() => {
    if (disabled || typeof window === "undefined") {
      setCompact(false);
      return;
    }
    const update = () => {
      const w = rootRef.current?.clientWidth || window.innerWidth;
      setCompact(w <= MEMORY_SINGLE_COLUMN_MAX_WIDTH_PX);
    };
    update();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && rootRef.current) {
      ro = new ResizeObserver(update);
      ro.observe(rootRef.current);
    }
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [disabled, rootRef]);

  return disabled ? false : compact;
}

export interface InlineMemoryDraft {
  fact: string;
  summary: string;
  category: string;
  temporalKind: AssistantMemoryTemporalKind;
  tagsText: string;
  appliesTo: string;
  pinned: boolean;
}

export interface CompactMemoryUtilizationStats {
  total: number;
  activeNodes: number;
  recalled: number;
  neverRecalled: number;
  durable: number;
  transient: number;
  coreNodes: number;
  archivalNodes: number;
  usefulNodes: number;
  unhitNodes: number;
  highHitNodes: number;
  needsVerificationNodes: number;
  totalRecalls: number;
  totalUseful: number;
  utilizationRatePct: number;
  effectivePct: number;
  ratePct: number;
}

export function MemoryInlineCreateForm({
  draft,
  saving,
  onChangeDraft,
  onSubmit,
  onCancel,
}: {
  draft: InlineMemoryDraft;
  saving: boolean;
  onChangeDraft: (updater: (prev: InlineMemoryDraft) => InlineMemoryDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const handleFactChange = (nextFact: string) => {
    const inferred = inferQuickMemoryCategory(nextFact);
    onChangeDraft((prev) => ({
      ...prev,
      fact: nextFact,
      category: prev.category === "偏好" && nextFact.trim().length > 3 ? inferred.category : prev.category,
      temporalKind: prev.category === "偏好" && nextFact.trim().length > 3 ? inferred.temporalKind : prev.temporalKind,
    }));
  };

  return (
    <form
      className="amm-inline-create-card"
      data-testid="memory-inline-create-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className="amm-inline-create-head">
        <strong>新建记忆</strong>
        <PocketIconButton size="sm" tooltip="收起" disabled={saving} onClick={onCancel}>
          <X size={13} />
        </PocketIconButton>
      </div>
      <div className="amm-field">
        <label className="amm-field-label" htmlFor="amm-fact-input">
          内容
        </label>
        <PocketTextarea
          id="amm-fact-input"
          rows={2}
          maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
          value={draft.fact}
          disabled={saving}
          onChange={(e) => handleFactChange(e.target.value)}
          placeholder="例如：整理周报时先列结论，再附两条案例。"
        />
      </div>
      <div className="amm-inline-create-row">
        <div className="amm-field">
          <label className="amm-field-label" htmlFor="amm-summary-input">
            标题（可选）
          </label>
          <PocketInput
            id="amm-summary-input"
            maxLength={ASSISTANT_MEMORY_LIMITS.maxSummaryChars}
            value={draft.summary}
            disabled={saving}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, summary: e.target.value }))}
            placeholder="默认自动提炼简短标题"
          />
        </div>
        <div className="amm-field">
          <span className="amm-field-label">分类</span>
          <div className="amm-category-presets">
            {MEMORY_CATEGORY_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`amm-preset-chip${draft.category === preset ? " is-active" : ""}`}
                onClick={() => onChangeDraft((prev) => ({ ...prev, category: preset }))}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="amm-inline-create-foot">
        <div className="amm-inline-pin-wrap">
          <PocketSwitch
            checked={draft.pinned}
            onCheckedChange={(checked) => onChangeDraft((prev) => ({ ...prev, pinned: checked }))}
            label="钉选为常驻记忆"
          />
          <span className="amm-field-label">钉选为常驻记忆</span>
        </div>
        <div className="amm-inline-create-actions">
          <PocketButton type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
            取消
          </PocketButton>
          <PocketButton
            type="submit"
            size="sm"
            variant="primary"
            disabled={saving || !draft.fact.trim()}
            data-testid="memory-form-submit"
          >
            {saving ? "保存中…" : "保存"}
          </PocketButton>
        </div>
      </div>
    </form>
  );
}

export function MemoryCompactOverview({
  totalNodes,
  totalEdges,
  engineTooltip,
  utilizationStats,
  filter,
  filterItems,
  onSelectFilter,
  studioBucket,
  studioBucketCounts,
  autoMemoryEnabled,
  onSelectBucket,
  sortBy,
  sortOptions,
  onSelectSort,
  maintenanceBar,
}: {
  totalNodes: number;
  totalEdges: number;
  engineTooltip: string;
  utilizationStats: CompactMemoryUtilizationStats;
  filter: MemoryFilterKey;
  filterItems: ReadonlyArray<{ id: MemoryFilterKey; label: string; count: number }>;
  onSelectFilter: (next: MemoryFilterKey) => void;
  studioBucket: MemoryStudioBucket;
  studioBucketCounts: Record<MemoryStudioBucket, number>;
  autoMemoryEnabled: boolean;
  onSelectBucket: (next: MemoryStudioBucket) => void;
  sortBy: MemorySortKey;
  sortOptions: ReadonlyArray<{ value: string; label: string }>;
  onSelectSort: (next: MemorySortKey) => void;
  maintenanceBar: ReactNode;
}) {
  const activeFilterLabel = filter !== "all"
    ? filterItems.find((item) => item.id === filter)?.label ?? null
    : null;
  const hasActiveFilter = Boolean(activeFilterLabel) || studioBucket !== "all";

  return (
    <details className="amm-overview-disclosure" data-testid="memory-overview-disclosure">
      <summary className="amm-overview-summary" data-testid="memory-overview-toggle" title={`云端记忆同步 · ${engineTooltip}`}>
        <div className="amm-overview-summary-left">
          <span className="amm-overview-summary-text" data-testid="memory-stats-summary">
            {totalNodes} 条记忆 · 命中率 <strong className="mono">{utilizationStats.utilizationRatePct}%</strong>
          </span>
          {totalEdges > 0 ? <span className="amm-overview-edges mono">{totalEdges} 关联</span> : null}
          {hasActiveFilter ? (
            <span className="amm-overview-active-tag" data-testid="memory-overview-active-filter">
              {activeFilterLabel ? `已筛：${activeFilterLabel}` : "已按分类筛选"}
            </span>
          ) : null}
        </div>
        <span className="amm-overview-toggle-label">
          <span>筛选与统计</span>
          <ChevronDown size={13} className="amm-overview-chevron" aria-hidden="true" />
        </span>
      </summary>

      <div className="amm-overview-body" data-testid="memory-overview-panel">
        <section className="amm-hitrate-compact" data-testid="memory-hitrate-hero" aria-label="记忆命中率概览">
          <div className="amm-hitrate-compact-cell" data-testid="memory-stat-hitrate">
            <span className="amm-hitrate-label">整体命中率</span>
            <div className="amm-hitrate-compact-row">
              <strong className="amm-hitrate-compact-val mono" data-testid="memory-utilization-rate-pct">
                {utilizationStats.utilizationRatePct}%
              </strong>
              <span className="amm-hitrate-sub mono">
                采用 {utilizationStats.totalUseful} 次 · 召回 {utilizationStats.totalRecalls} 次
              </span>
            </div>
          </div>
          <div className="amm-hitrate-compact-cell" data-testid="memory-stat-effective">
            <span className="amm-hitrate-label">高效采用</span>
            <div className="amm-hitrate-compact-row">
              <strong className="amm-hitrate-compact-val mono">
                {utilizationStats.highHitNodes} / {utilizationStats.activeNodes}
              </strong>
              <span className="amm-hitrate-sub">
                实际采用 {utilizationStats.usefulNodes}/{utilizationStats.activeNodes} 条（{utilizationStats.effectivePct}%）· 曾被召回 {utilizationStats.ratePct}%（{utilizationStats.recalled}/{utilizationStats.activeNodes}）
              </span>
            </div>
          </div>
        </section>

        <div className="amm-overview-controls">
          <div className="amm-filters" role="group" aria-label="按命中效率筛选记忆">
            {filterItems.map((opt) => {
              const active = filter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`amm-filter-tab${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  data-testid={`memory-filter-${opt.id}`}
                  onClick={() => onSelectFilter(opt.id)}
                >
                  <span>{opt.label}</span>
                  <span className="amm-filter-count">{opt.count}</span>
                </button>
              );
            })}
          </div>
          <div className="amm-sort-wrap" data-testid="memory-sort-select">
            <PocketSelect
              size="sm"
              ariaLabel="按命中效率排序"
              value={sortBy}
              options={[...sortOptions]}
              onValueChange={(next) => onSelectSort(next as MemorySortKey)}
            />
          </div>
        </div>

        <MemoryStudioCategoryBar
          bucket={studioBucket}
          counts={studioBucketCounts}
          autoMemoryEnabled={autoMemoryEnabled}
          onSelect={onSelectBucket}
        />

        {maintenanceBar}
      </div>
    </details>
  );
}

export interface CompactEdgePickerProps {
  neighbors: ReadonlyArray<{ edge: AssistantMemoryEdge; other: AssistantMemoryNode }>;
  confidenceLabel?: string;
  addingEdge: boolean;
  edgeTargetId: string;
  edgeTargetOptions: ReadonlyArray<{ value: string; label: string; badge?: string }>;
  edgeRelation: AssistantMemoryEdgeRelation;
  edgeRelationOptions: ReadonlyArray<{ value: string; label: string }>;
  edgeRelationLabels?: Record<AssistantMemoryEdgeRelation, string>;
  edgeReason: string;
  savingEdge: boolean;
  onSelectNeighbor: (nodeId: string) => void;
  onRemoveEdge: (edgeId: string) => void;
  onToggleAddEdge: () => void;
  onChangeTarget: (id: string) => void;
  onChangeRelation: (rel: AssistantMemoryEdgeRelation) => void;
  onChangeReason: (reason: string) => void;
  onCancelEdge: () => void;
  onSaveEdge: () => void;
}

/** Shared associative neighbor list & add-edge picker used by both single-column cards and wide detail pane. */
export function MemoryNeighborsContent({ meta }: { meta: CompactEdgePickerProps }) {
  return (
    <>
      {meta.addingEdge ? (
        <div className="amm-edge-picker" data-testid="memory-edge-picker">
          <div className="amm-edge-picker-grid">
            <PocketSelect ariaLabel="选择目标记忆" value={meta.edgeTargetId} options={[...meta.edgeTargetOptions]} placeholder="选择记忆" onValueChange={meta.onChangeTarget} />
            <PocketSelect ariaLabel="选择关联关系" value={meta.edgeRelation} options={[...meta.edgeRelationOptions]} onValueChange={(v) => meta.onChangeRelation(v as AssistantMemoryEdgeRelation)} />
          </div>
          <PocketInput value={meta.edgeReason} onChange={(e) => meta.onChangeReason(e.target.value)} placeholder="关联说明（可选）" aria-label="关联原因" />
          <div className="amm-edge-picker-actions">
            <PocketButton size="sm" variant="ghost" onClick={meta.onCancelEdge}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" disabled={meta.savingEdge || !meta.edgeTargetId} data-testid="memory-edge-save-btn" onClick={meta.onSaveEdge}>{meta.savingEdge ? "保存中…" : "确认"}</PocketButton>
          </div>
        </div>
      ) : null}
      {meta.neighbors.length === 0 ? (
        <div className="amm-empty-inline">暂无关联记忆</div>
      ) : (
        <div className="amm-neighbor-list">
          {meta.neighbors.map(({ edge, other }) => (
            <div key={edge.id} className="amm-neighbor-row">
              <button type="button" className="amm-neighbor-pill" data-testid={`memory-neighbor-${other.id}`} onClick={() => meta.onSelectNeighbor(other.id)}>
                <span className="amm-neighbor-label">{other.summary || other.fact}</span>
                {meta.edgeRelationLabels ? (
                  <span className={`amm-neighbor-rel rel-${edge.relation}`}>{meta.edgeRelationLabels[edge.relation]}</span>
                ) : null}
                <ArrowUpRight size={12.5} className="amm-neighbor-arrow" />
              </button>
              <PocketIconButton size="sm" tooltip="移除关联" data-testid={`memory-edge-remove-${edge.id}`} onClick={() => meta.onRemoveEdge(edge.id)}>
                <X size={12.5} />
              </PocketIconButton>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Single-column unified selected card combining title, body, direct Pin/Edit/Delete actions, usage once, and collapsed details. */
export function MemoryUnifiedCompactCard({
  node,
  hopBadge,
  temporalLabel,
  updatedLabel,
  validityLabel,
  inlineEditing,
  onTogglePin,
  onToggleEdit,
  onOpenFullEditModal,
  onRequestDelete,
  onCloseInlineEdit,
  meta,
}: {
  node: AssistantMemoryNode;
  hopBadge?: { hop: number } | null;
  temporalLabel: string;
  updatedLabel: string;
  validityLabel?: { label: string; tone: "blush" | "warn" } | null;
  inlineEditing: boolean;
  onTogglePin: () => void;
  onToggleEdit: () => void;
  onOpenFullEditModal: () => void;
  onRequestDelete: () => void;
  onCloseInlineEdit: () => void;
  meta: CompactEdgePickerProps;
}) {
  const displayTitle = stripMemoryMarkdownNoise(node.summary || node.category || "记忆详情");
  const hitBucket = classifyMemoryHitBucket(node);
  const usagePair = formatMemoryUsagePair(node);
  const hitBadge = formatMemoryHitRateBadge(node);
  const recallCount = normalizeMemoryHitCount(node.recallCount);
  const usefulCount = normalizeMemoryHitCount(node.usefulCount);

  return (
    <article
      className="amm-unified-card is-selected"
      data-testid={`memory-list-item-${node.id}`}
      data-useful-count={usefulCount}
      data-recall-count={recallCount}
      aria-label={`记忆：${displayTitle}`}
    >
      <div className="amm-unified-inner" data-testid="assistant-memory-detail">
        <div className="amm-unified-head">
          <div className="amm-detail-title-wrap">
            <div className="amm-unified-title-row">
              <h3 className="amm-detail-summary">{displayTitle}</h3>
              {hopBadge ? (
                <span className={`amm-hop-tag hop-${Math.min(2, hopBadge.hop)}`} data-testid={`memory-hop-badge-${node.id}`}>
                  {hopBadge.hop === 0 ? "直连" : "联想"}
                </span>
              ) : null}
            </div>
            <div className="amm-detail-meta-line">
              <span>{node.category || "记忆"}</span>
              <span>·</span>
              <span>{temporalLabel}</span>
              <span>·</span>
              <span>更新于 {updatedLabel}</span>
              {validityLabel ? <PocketBadge tone={validityLabel.tone}>{validityLabel.label}</PocketBadge> : null}
            </div>
          </div>

          <div className="amm-detail-actions" onClick={(e) => e.stopPropagation()}>
            <PocketIconButton size="sm" tooltip={node.pinned ? "取消钉选" : "钉选"} data-testid="memory-pin-toggle-btn" onClick={onTogglePin}>
              {node.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </PocketIconButton>
            <PocketIconButton size="sm" tooltip={inlineEditing ? "退出行内编辑" : "行内编辑"} data-testid="memory-edit-btn" onClick={onToggleEdit}>
              <Pencil size={14} />
            </PocketIconButton>
            <PocketIconButton size="sm" className="amm-danger-icon-btn" tooltip="删除" data-testid="memory-delete-btn" onClick={onRequestDelete}>
              <Trash2 size={14} />
            </PocketIconButton>
          </div>
        </div>

        {inlineEditing ? (
          <MemoryInlineEditor key={node.id} node={node} onClose={onCloseInlineEdit} onOpenFullModal={onOpenFullEditModal} />
        ) : (
          <p className="amm-detail-fact">{node.fact}</p>
        )}

        <div className="amm-unified-usage" data-testid="memory-detail-usage">
          <span className="amm-item-usage-counts mono" data-testid={`memory-item-usage-${node.id}`}>{usagePair}</span>
          <span className={`amm-hit-pill is-${hitBucket}`} data-testid={`memory-item-hitrate-${node.id}`}>{hitBadge}</span>
        </div>

        {node.tags.length > 0 ? (
          <div className="amm-tags-row">
            {node.tags.map((tag) => (<span key={tag} className="amm-tag">#{tag}</span>))}
          </div>
        ) : null}

        <details className="amm-more" data-testid="memory-details-drawer">
          <summary className="amm-more-summary">
            <span>关联与详情 · {meta.neighbors.length} 关联 · 可信度 {meta.confidenceLabel}</span>
            <ChevronDown size={13} className="amm-more-chevron" />
          </summary>
          <div className="amm-more-body" data-testid="memory-neighbors">
            {meta.edgeTargetOptions.length > 0 ? (
              <PocketButton size="sm" variant="ghost" data-testid="memory-add-edge-toggle" onClick={meta.onToggleAddEdge}>
                <Plus size={12.5} /><span>{meta.addingEdge ? "收起" : "添加关联"}</span>
              </PocketButton>
            ) : null}
            <MemoryNeighborsContent meta={meta} />
            {node.appliesTo ? <div className="amm-more-kv">适用场景：{node.appliesTo}</div> : null}
            {node.sourceQuote ? <div className="amm-more-kv">来源摘录：「{node.sourceQuote}」</div> : null}
          </div>
        </details>
      </div>
    </article>
  );
}
