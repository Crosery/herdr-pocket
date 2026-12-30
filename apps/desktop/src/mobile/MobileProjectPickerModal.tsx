/**
 * Pocket-styled searchable project directory modal for H5 / HarmonyOS mobile sessions views.
 * Allows two-tap location of any project ("哪个项目的哪个会话") without scrolling through dozens
 * of mixed sessions, with cross-device same-name project disambiguation.
 * Built on PocketModal and PocketInput primitives.
 */
import { useEffect, useMemo, useState } from "react";
import { Check, Folder, Search, X } from "lucide-react";
import { PocketInput, PocketModal } from "../components/PocketUI";
import { SpaceTileIcon } from "../shell/spaceIcon";
import type { MobileProjectSelection, ProjectDirectoryEntry } from "./mobileSessionFilters";

export interface MobileProjectPickerModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projects: readonly ProjectDirectoryEntry[];
  readonly totalSessions: number;
  readonly activeSelection: MobileProjectSelection | null;
  readonly multiHost?: boolean;
  readonly onSelectProject: (selection: MobileProjectSelection | null) => void;
}

export function MobileProjectPickerModal({
  open,
  onOpenChange,
  projects,
  totalSessions,
  activeSelection,
  multiHost = false,
  onSelectProject,
}: MobileProjectPickerModalProps) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.space.toLowerCase().includes(q) ||
        p.deviceName.toLowerCase().includes(q) ||
        (p.repoHint?.toLowerCase().includes(q) ?? false) ||
        p.deviceNames.some((n) => n.toLowerCase().includes(q)),
    );
  }, [projects, query]);

  const pick = (selection: MobileProjectSelection | null) => {
    onSelectProject(selection);
    onOpenChange(false);
  };

  const isSelected = (entry: ProjectDirectoryEntry) =>
    Boolean(
      activeSelection &&
        activeSelection.space === entry.space &&
        (!activeSelection.deviceId || activeSelection.deviceId === entry.deviceId),
    );

  return (
    <PocketModal
      open={open}
      onOpenChange={onOpenChange}
      title="选择项目"
      subtitle={`共 ${projects.length} 个项目 · ${totalSessions} 个会话`}
      icon={<Folder size={17} />}
      width={440}
      className="mp-proj-modal"
    >
      <div className="mp-proj-body" data-testid="mobile-project-picker-modal">
        <div className="mp-proj-search-row">
          <span className="mp-proj-search-ic" aria-hidden>
            <Search size={14} />
          </span>
          <PocketInput
            value={query}
            data-testid="mobile-project-picker-search"
            placeholder="搜项目名、目录或电脑…"
            onChange={(e) => setQuery(e.target.value)}
            aria-label="筛选项目"
          />
          {query ? (
            <button
              type="button"
              className="mp-proj-clear-btn"
              aria-label="清除搜索"
              onClick={() => setQuery("")}
            >
              <X size={14} />
            </button>
          ) : null}
        </div>

        <div className="mp-proj-list" role="listbox" aria-label="项目列表" data-testid="mobile-project-picker-list">
          {!query.trim() ? (
            <button
              type="button"
              role="option"
              aria-selected={!activeSelection}
              data-testid="mobile-project-picker-all"
              className={`mp-proj-row${!activeSelection ? " is-active" : ""}`}
              onClick={() => pick(null)}
            >
              <span className="mp-proj-all-ic" aria-hidden>
                <Folder size={16} />
              </span>
              <span className="mp-proj-info">
                <span className="mp-proj-name truncate">全部项目</span>
                <span className="mp-proj-hint truncate">查看全部 {projects.length} 个项目中的会话</span>
              </span>
              <span className="mp-proj-counts">
                <span className="mp-proj-badge is-total num">共 {totalSessions}</span>
                {!activeSelection ? <Check size={15} className="mp-proj-check" aria-hidden /> : null}
              </span>
            </button>
          ) : null}

          {filtered.length === 0 ? (
            <div className="mp-proj-empty" data-testid="mobile-project-picker-empty">
              <span>没有匹配「{query.trim()}」的项目</span>
              <button type="button" className="mp-proj-reset-link" onClick={() => setQuery("")}>
                清空关键词
              </button>
            </div>
          ) : (
            filtered.map((entry) => {
              const selected = isSelected(entry);
              const showHostTag = entry.duplicateAcrossDevices || multiHost;
              const testId = entry.duplicateAcrossDevices
                ? `mobile-project-picker-item-${entry.deviceId}-${entry.space}`
                : `mobile-project-picker-item-${entry.space}`;
              const hintParts = [
                entry.repoHint,
                !showHostTag && entry.deviceNames.length > 0 ? entry.deviceNames.join(" / ") : null,
              ].filter(Boolean);
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid={testId}
                  data-project-id={entry.id}
                  data-device-id={entry.deviceId}
                  className={`mp-proj-row${selected ? " is-active" : ""}`}
                  onClick={() => pick({ space: entry.space, deviceId: entry.deviceId })}
                >
                  <SpaceTileIcon
                    spaceKey={`${entry.deviceId}\u0000${entry.space}`}
                    name={entry.space}
                    blocked={entry.blocked > 0}
                    size="md"
                  />
                  <span className="mp-proj-info">
                    <span className="mp-proj-title-line">
                      <span className="mp-proj-name truncate">{entry.space}</span>
                      {showHostTag && entry.deviceName ? (
                        <span
                          className={`mp-proj-host-tag${entry.duplicateAcrossDevices ? " is-dup" : ""}`}
                          data-testid={`mobile-project-picker-host-${entry.deviceId}-${entry.space}`}
                        >
                          {entry.deviceName}
                        </span>
                      ) : null}
                    </span>
                    {hintParts.length > 0 ? (
                      <span className="mp-proj-hint mono truncate">{hintParts.join(" · ")}</span>
                    ) : null}
                    <span className="mp-proj-badges">
                      {entry.blocked > 0 ? (
                        <span className="mp-proj-badge is-blocked num">需要你 {entry.blocked}</span>
                      ) : null}
                      {entry.working > 0 ? (
                        <span className="mp-proj-badge is-working num">运行中 {entry.working}</span>
                      ) : null}
                      {entry.done > 0 ? (
                        <span className="mp-proj-badge is-done num">已完成 {entry.done}</span>
                      ) : null}
                      <span className="mp-proj-badge is-total num">共 {entry.count}</span>
                    </span>
                  </span>
                  {selected ? <Check size={15} className="mp-proj-check" aria-hidden /> : null}
                </button>
              );
            })
          )}
        </div>
      </div>
    </PocketModal>
  );
}
