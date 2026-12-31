import { Layers, Moon, Pin, Sparkles, Trash2 } from "lucide-react";
import type { BrowserHubGovernanceSummary } from "../lib/browserSpaceDisplay";
import { PocketButton } from "./PocketUI";

export type HubQuickStatFilter = "all" | "active" | "hibernated" | "ai_temp" | "pinned" | "handoff" | "working";

export interface BrowserHubGovernanceStripProps {
  summary: BrowserHubGovernanceSummary;
  activeFilter: HubQuickStatFilter;
  cleaning: boolean;
  onSelectFilter: (next: HubQuickStatFilter) => void;
  onCleanIdle: () => void;
}

/**
 * Dedicated in-flow governance & resource summary strip rendered cleanly below the Hub title bar
 * (zero overlap with the header title or search input across all viewport widths and Light/Dark themes).
 */
export function BrowserHubGovernanceStrip({
  summary,
  activeFilter,
  cleaning,
  onSelectFilter,
  onCleanIdle,
}: BrowserHubGovernanceStripProps) {
  const cleanableTotal = summary.cleanableIdleAiSpaces + summary.cleanableNativePanels;
  const hasAnyContent = summary.totalSpaces > 0 || cleanableTotal > 0;
  if (!hasAnyContent) return null;

  const toggleFilter = (target: HubQuickStatFilter) => {
    onSelectFilter(activeFilter === target ? "all" : target);
  };

  return (
    <div
      className="bhub-gov-strip"
      data-testid="browser-hub-governance-strip"
      role="region"
      aria-label="浏览器空间状态与内存概览"
    >
      <div className="bhub-gov-metrics">
        <button
          type="button"
          className={`bhub-stat-chip is-live${activeFilter === "active" ? " is-selected" : ""}`}
          data-testid="browser-hub-stat-active"
          aria-pressed={activeFilter === "active"}
          onClick={() => toggleFilter("active")}
        >
          <span className="bhub-stat-dot is-live" aria-hidden="true" />
          <span>运行中</span>
          <strong className="mono">{summary.activeSpaces}</strong>
        </button>

        {summary.hibernatedSpaces > 0 ? (
          <button
            type="button"
            className={`bhub-stat-chip is-hibernated${activeFilter === "hibernated" ? " is-selected" : ""}`}
            data-testid="browser-hub-stat-hibernated"
            aria-pressed={activeFilter === "hibernated"}
            onClick={() => toggleFilter("hibernated")}
          >
            <Moon size={11} aria-hidden="true" />
            <span>已休眠</span>
            <strong className="mono">{summary.hibernatedSpaces}</strong>
          </button>
        ) : null}

        {summary.aiTempSpaces > 0 ? (
          <button
            type="button"
            className={`bhub-stat-chip is-ai-temp${activeFilter === "ai_temp" ? " is-selected" : ""}`}
            data-testid="browser-hub-stat-ai-temp"
            aria-pressed={activeFilter === "ai_temp"}
            onClick={() => toggleFilter("ai_temp")}
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>AI 临时</span>
            <strong className="mono">{summary.aiTempSpaces}</strong>
          </button>
        ) : null}

        {summary.pinnedSpaces > 0 ? (
          <button
            type="button"
            className={`bhub-stat-chip is-pinned${activeFilter === "pinned" ? " is-selected" : ""}`}
            data-testid="browser-hub-stat-pinned"
            aria-pressed={activeFilter === "pinned"}
            onClick={() => toggleFilter("pinned")}
          >
            <Pin size={11} aria-hidden="true" />
            <span>已固定</span>
            <strong className="mono">{summary.pinnedSpaces}</strong>
          </button>
        ) : null}

        <span className="bhub-gov-mem-note mono" data-testid="browser-hub-resource-summary">
          <Layers size={11} aria-hidden="true" />
          <span>
            共 {summary.totalPages} 页 · 活跃渲染 {summary.activeSpaces} 个
            {summary.estimatedSavedMb > 0 ? ` · 休眠约省 ${summary.estimatedSavedMb} MB` : ""}
          </span>
        </span>
      </div>

      <div className="bhub-gov-actions">
        <PocketButton
          size="sm"
          variant={cleanableTotal > 0 ? "soft" : "ghost"}
          disabled={cleaning || cleanableTotal === 0}
          data-testid="browser-hub-clean-idle-btn"
          title={
            cleanableTotal > 0
              ? "清理堆积的闲置 AI 空间并休眠后台空闲页（始终保留已固定与正在查看的空间）"
              : "当前无堆积的闲置 AI 空间或重复页（固定与当前查看空间受保护）"
          }
          onClick={onCleanIdle}
        >
          <Trash2 size={12} aria-hidden="true" />
          <span>
            {cleaning
              ? "清理中…"
              : cleanableTotal > 0
                ? `一键清理闲置浏览器 (${cleanableTotal})`
                : "一键清理闲置浏览器"}
          </span>
        </PocketButton>
      </div>
    </div>
  );
}
