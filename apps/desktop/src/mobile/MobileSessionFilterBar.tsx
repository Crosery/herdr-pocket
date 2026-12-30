/**
 * Top one-tap horizontal filter bar for H5 mobile sessions tabs:
 * [项目 (N) ▾] / [项目名 (M) ✕], [全部 N], [仅活跃 M], [已完成 K],
 * followed by popular space/project capsules with cross-device disambiguation & live status dots.
 */
import { ChevronDown, Folder, X } from "lucide-react";
import { formatMobileProjectLabel, type ProjectDirectoryEntry } from "./mobileSessionFilters";

export interface MobileSessionFilterBarProps {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly blockedCount: number;
  readonly doneCount: number;
  readonly activeOnly: boolean;
  readonly doneOnly: boolean;
  readonly hasStatusFilter: boolean;
  readonly activeProject: ProjectDirectoryEntry | null;
  readonly spaces: readonly ProjectDirectoryEntry[];
  readonly onOpenProjectPicker?: () => void;
  readonly onClearSpace?: () => void;
  readonly onResetAll: () => void;
  readonly onToggleActiveOnly: () => void;
  readonly onToggleDoneOnly: () => void;
  readonly onToggleProject: (entry: ProjectDirectoryEntry) => void;
}

export function MobileSessionFilterBar({
  totalCount,
  activeCount,
  blockedCount,
  doneCount,
  activeOnly,
  doneOnly,
  hasStatusFilter,
  activeProject,
  spaces,
  onOpenProjectPicker,
  onClearSpace,
  onResetAll,
  onToggleActiveOnly,
  onToggleDoneOnly,
  onToggleProject,
}: MobileSessionFilterBarProps) {
  if (totalCount === 0) return null;

  const isAllSelected = !activeOnly && !doneOnly && !hasStatusFilter && !activeProject;
  const showDoneChip = doneCount > 0 || doneOnly;
  const activeProjectLabel = formatMobileProjectLabel(activeProject);

  return (
    <div
      className="mp-qf-bar"
      data-testid="mobile-session-filter-bar"
      role="toolbar"
      aria-label="快速筛选会话"
    >
      <div className="mp-qf-row">
        {spaces.length > 0 && onOpenProjectPicker ? (
          activeProject && activeProjectLabel ? (
            <div className="mp-qf-proj-pill is-active" data-testid="mobile-qf-project-active">
              <button
                type="button"
                className="mp-qf-proj-main"
                data-testid="mobile-qf-project-trigger"
                aria-label={`当前项目 ${activeProjectLabel}，点击切换项目`}
                onClick={onOpenProjectPicker}
              >
                <Folder size={12} aria-hidden />
                <span className="mp-qf-label">{activeProjectLabel}</span>
                <span className="mp-qf-count num">({activeProject.count})</span>
              </button>
              <button
                type="button"
                className="mp-qf-proj-clear"
                data-testid="mobile-qf-project-clear"
                aria-label={`清除项目筛选 ${activeProjectLabel}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onClearSpace) onClearSpace();
                  else onToggleProject(activeProject);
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
          const selected = activeProject?.id === sp.id;
          const dotKind =
            sp.blocked > 0 ? "blocked" : sp.working > 0 ? "working" : sp.done > 0 ? "done" : "idle";
          const label = formatMobileProjectLabel(sp) ?? sp.space;
          const testId = sp.duplicateAcrossDevices
            ? `mobile-qf-space-${sp.deviceId}-${sp.space}`
            : `mobile-qf-space-${sp.space}`;
          return (
            <button
              key={sp.id}
              type="button"
              className={`mp-qf-chip is-space${selected ? " is-active" : ""}`}
              data-testid={testId}
              data-device-id={sp.deviceId}
              aria-pressed={selected}
              onClick={() => onToggleProject(sp)}
            >
              <span className={`mp-qf-dot is-${dotKind}`} aria-hidden />
              <span className="mp-qf-label">{label}</span>
              <span className="mp-qf-count num">{sp.count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
