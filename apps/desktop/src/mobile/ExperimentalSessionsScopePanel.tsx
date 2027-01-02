import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { Check, ChevronRight, Folder, Laptop, Monitor, MonitorDown } from "lucide-react";
import type { Device } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, fs } from "../components/PocketUI";
import { openPortalSurface } from "../lib/portalClient";
import { updateSettings } from "../lib/store";

export interface ExperimentalSessionsScopePanelProps {
  panelRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  hosts: readonly Device[];
  hostFilter: string | null;
  onlineHostsCount: number;
  totalCount: number;
  hostCounts: Readonly<Record<string, number>>;
  projectCount: number;
  handoffSnapshot: string | null;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onClose: (restoreFocus?: boolean) => void;
  onOpenProjects: () => void;
  onOpenHandoff: () => void;
  onOpenDevices: () => void;
}

/** Collapsible computer-scope, project-directory, and desktop-handoff panel for H5 Sessions Hub. */
export function ExperimentalSessionsScopePanel({
  panelRef,
  open,
  hosts,
  hostFilter,
  onlineHostsCount,
  totalCount,
  hostCounts,
  projectCount,
  handoffSnapshot,
  onKeyDown,
  onClose,
  onOpenProjects,
  onOpenHandoff,
  onOpenDevices,
}: ExperimentalSessionsScopePanelProps) {
  return (
    <div
      ref={panelRef}
      id="mp-exp-scope-panel"
      role="region"
      aria-label="切换电脑与协作入口"
      data-testid="mp-exp-scope-panel"
      className={`mp-exp-scope-panel${open ? " is-open" : ""}`}
      hidden={!open}
      inert={!open}
      onKeyDown={onKeyDown}
    >
      <div className="mp-exp-scope-card">
        <div className="mp-exp-scope-head">
          <span className="mp-exp-scope-sec-label">选择电脑范围</span>
          <PocketButton size="sm" variant="ghost" data-testid="mp-exp-scope-close-btn" onClick={() => onClose(true)}>
            收起
          </PocketButton>
        </div>
        <div className="mp-exp-scope-list" role="group" aria-label="电脑范围">
          <button
            type="button"
            className={`mp-exp-scope-opt${!hostFilter ? " is-active" : ""}`}
            data-testid="mp-exp-scope-all"
            onClick={() => { updateSettings({ hostFilter: null }); onClose(true); }}
          >
            <span className={`mp-exp-online-dot${onlineHostsCount > 0 ? " is-online" : ""}`} aria-hidden="true" />
            <span className="grow truncate" style={{ fontWeight: 700 }}>全部电脑</span>
            <span className="num faint" style={{ fontSize: fs(12) }}>{totalCount}</span>
            {!hostFilter ? <Check size={14} className="mp-exp-scope-check" aria-hidden="true" /> : null}
          </button>
          {hosts.map((h) => {
            const active = hostFilter === h.id;
            return (
              <div key={h.id} className={`mp-exp-scope-host-row${active ? " is-active" : ""}`}>
                <button
                  type="button"
                  className="mp-exp-scope-opt-main"
                  data-testid={`mp-exp-scope-host-${h.id}`}
                  onClick={() => { updateSettings({ hostFilter: active ? null : h.id }); onClose(true); }}
                >
                  <span className={`mp-exp-online-dot${h.online ? " is-online" : ""}`} aria-hidden="true" />
                  <Laptop size={14} className="faint" aria-hidden="true" />
                  <span className="grow truncate" style={{ fontWeight: 700 }}>{h.name}</span>
                  <span className="num faint" style={{ fontSize: fs(12) }}>{hostCounts[h.id] ?? 0}</span>
                  {active ? <Check size={14} className="mp-exp-scope-check" aria-hidden="true" /> : null}
                </button>
                {h.online ? (
                  <PocketIconButton
                    size="sm"
                    tooltip={`打开 ${h.name} 远程桌面`}
                    onClick={() => {
                      onClose(false);
                      void openPortalSurface(h.id, { kind: "window", title: h.name }).catch(() => {});
                    }}
                  >
                    <Monitor size={14} />
                  </PocketIconButton>
                ) : null}
              </div>
            );
          })}
        </div>
        {projectCount > 0 ? (
          <div className="mp-exp-scope-collab">
            <div className="mp-exp-scope-sec-label">按项目定位</div>
            <button
              type="button"
              className="mp-exp-scope-opt"
              data-testid="mp-exp-scope-open-projects"
              onClick={onOpenProjects}
            >
              <Folder size={14} className="faint" aria-hidden="true" />
              <span className="grow truncate" style={{ fontWeight: 700 }}>全部项目（{projectCount} 个项目）</span>
              <ChevronRight size={14} className="faint" aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {handoffSnapshot ? (
          <div className="mp-exp-scope-collab">
            <button type="button" className="mp-exp-scope-opt" data-testid="phone-handoff" onClick={onOpenHandoff}>
              <MonitorDown size={14} className="faint" aria-hidden="true" />
              <span className="grow truncate" style={{ fontWeight: 700 }}>继续电脑端会话</span>
              <ChevronRight size={14} className="faint" aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {hosts.length > 0 ? (
          <div className="mp-exp-scope-footer">
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="mp-exp-scope-manage-devices"
              onClick={() => { onClose(false); onOpenDevices(); }}
            >
              管理设备与组件更新
            </PocketButton>
          </div>
        ) : null}
      </div>
    </div>
  );
}
