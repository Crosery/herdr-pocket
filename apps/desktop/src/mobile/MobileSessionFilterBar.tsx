/**
 * Top one-tap horizontal filter bar for H5 mobile sessions tabs:
 * [项目 (N) ▾] / [项目名 (M) ✕], [全部 N], [仅活跃 M], [已完成 K],
 * followed by popular space/project capsules with live status dots & counts.
 */
import { ChevronDown, Folder, X } from "lucide-react";
import type { SpaceFilterChipSummary } from "./mobileSessionFilters";

export interface MobileSessionFilterBarProps {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly blockedCount: number;
  readonly doneCount: number;
  readonly activeOnly: boolean;
  readonly doneOnly: boolean;
  readonly hasStatusFilter: boolean;
  readonly activeSpace: string | null;
  readonly activeSpaceCount?: number;
  readonly spaces: readonly SpaceFilterChipSummary[];
  readonly onOpenProjectPicker?: () => void;
  readonly onClearSpace?: () => void;
  readonly onResetAll: () => void;
  readonly onToggleActiveOnly: () => void;
  readonly onToggleDoneOnly: () => void;
  readonly onToggleSpace: (space: string) => void;
}

export function MobileSessionFilterBar({
  totalCount,
  activeCount,
  blockedCount,
  doneCount,
  activeOnly,
  doneOnly,
  hasStatusFilter,
  activeSpace,
  activeSpaceCount,
  spaces,
  onOpenProjectPicker,
  onClearSpace,
  onResetAll,
  onToggleActiveOnly,
  onToggleDoneOnly,
  onToggleSpace,
}: MobileSessionFilterBarProps) {
  if (totalCount === 0) return null;

  const isAllSelected = !activeOnly && !doneOnly && !hasStatusFilter && !activeSpace;
  const showDoneChip = doneCount > 0 || doneOnly;

  return (
    <div
      className="mp-qf-bar"
      data-testid="mobile-session-filter-bar"
      role="toolbar"
      aria-label="快速筛选会话"
    >
      <div className="mp-qf-row">
        {spaces.length > 0 && onOpenProjectPicker ? (
          activeSpace ? (
            <div className="mp-qf-proj-pill is-active" data-testid="mobile-qf-project-active">
              <button
                type="button"
                className="mp-qf-proj-main"
                data-testid="mobile-qf-project-trigger"
                aria-label={`当前项目 ${activeSpace}，点击切换项目`}
                onClick={onOpenProjectPicker}
              >
                <Folder size={12} aria-hidden />
                <span className="mp-qf-label">{activeSpace}</span>
                {activeSpaceCount !== undefined ? (
                  <span className="mp-qf-count num">({activeSpaceCount})</span>
                ) : null}
              </button>
              <button
                type="button"
                className="mp-qf-proj-clear"
                data-testid="mobile-qf-project-clear"
                aria-label={`清除项目筛选 ${activeSpace}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onClearSpace) onClearSpace();
                  else onToggleSpace(activeSpace);
                }}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="mp-qf-chip is-project"
              data-testid="mobile-qf-project-trigger"
              aria-label={`按项目定位，共 ${spaces.length} 个项目`}
              onClick={onOpenProjectPicker}
            >
              <Folder size={12} aria-hidden />
              <span>项目</span>
              <span className="mp-qf-count num">({spaces.length})</span>
              <ChevronDown size={12} aria-hidden />
            </button>
          )
        ) : null}

        <button
          type="button"
          className={`mp-qf-chip${isAllSelected ? " is-active" : ""}`}
          data-testid="mobile-qf-all"
          aria-pressed={isAllSelected}
          onClick={onResetAll}
        >
          <span>全部</span>
          <span className="mp-qf-count num">{totalCount}</span>
        </button>

        <button
          type="button"
          className={`mp-qf-chip${activeOnly ? " is-active" : ""}${blockedCount > 0 ? " has-blocked" : ""}`}
          data-testid="mobile-qf-active"
          aria-pressed={activeOnly}
          onClick={onToggleActiveOnly}
        >
          {blockedCount > 0 ? (
            <span className="mp-qf-dot is-blocked" aria-label={`${blockedCount} 个需要你`} />
          ) : activeCount > 0 ? (
            <span className="mp-qf-dot is-working" aria-hidden />
          ) : null}
          <span>仅活跃</span>
          <span className="mp-qf-count num">{activeCount}</span>
        </button>

        {showDoneChip ? (
          <button
            type="button"
            className={`mp-qf-chip is-done-filter${doneOnly ? " is-active" : ""}`}
            data-testid="mobile-qf-done"
            aria-pressed={doneOnly}
            onClick={onToggleDoneOnly}
          >
            <span className="mp-qf-dot is-done" aria-hidden />
            <span>已完成</span>
            <span className="mp-qf-count num">{doneCount}</span>
          </button>
        ) : null}

        {spaces.map((sp) => {
          const selected = activeSpace === sp.space;
          const dotKind =
            sp.blocked > 0 ? "blocked" : sp.working > 0 ? "working" : sp.done > 0 ? "done" : "idle";
          return (
            <button
              key={sp.space}
              type="button"
              className={`mp-qf-chip is-space${selected ? " is-active" : ""}`}
              data-testid={`mobile-qf-space-${sp.space}`}
              aria-pressed={selected}
              onClick={() => onToggleSpace(sp.space)}
            >
              <span className={`mp-qf-dot is-${dotKind}`} aria-hidden />
              <span className="mp-qf-label">{sp.space}</span>
              <span className="mp-qf-count num">{sp.count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
