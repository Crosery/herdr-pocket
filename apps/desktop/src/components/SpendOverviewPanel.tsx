import { memo, useMemo, useState } from "react";
import type { HostUsageWindow, UsageRow } from "@herdr-pocket/protocol";
import type { AggregatedHostUsage } from "../lib/hostUsageStore";

type SpendDimension = "project" | "harness" | "model";

const WINDOW_TABS: readonly { id: HostUsageWindow; label: string }[] = [
  { id: "24h", label: "今日" },
  { id: "7d", label: "7天" },
  { id: "30d", label: "30天" },
];

const DIMENSION_TABS: readonly { id: SpendDimension; label: string }[] = [
  { id: "project", label: "项目" },
  { id: "harness", label: "工具" },
  { id: "model", label: "模型" },
];

/** Curated harmonious Pocket palette indices for segmented bars & project tiles. */
const PALETTE_SLOTS = 6;
/** Compact heat-grid cell count in popover vs settings view. */
const COMPACT_HEAT_CELLS = 14;
const FULL_HEAT_CELLS = 28;
/** Max entity tiles rendered per mode to keep layout calm and scannable. */
const COMPACT_MAX_TILES = 4;
const FULL_MAX_TILES = 8;

export function formatSpendUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost >= 100) return `$${cost.toFixed(0)}`;
  if (cost >= 10) return `$${cost.toFixed(1)}`;
  if (cost >= 0.01) return `$${cost.toFixed(2)}`;
  return `$${cost.toFixed(3)}`;
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function formatDayShort(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  return m ? `${Number(m[2])}/${Number(m[3])}` : key;
}

function heatLevel(cost: number, maxCost: number): 0 | 1 | 2 | 3 | 4 {
  if (cost <= 0 || maxCost <= 0) return 0;
  const ratio = cost / maxCost;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.48) return 3;
  if (ratio >= 0.22) return 2;
  return 1;
}

function normalizeDisplayName(raw: string, dim: SpendDimension): string {
  const clean = raw.trim();
  if (!clean) return "其他";
  if (dim === "harness") {
    const low = clean.toLowerCase();
    if (low === "claude" || low === "claude-code") return "Claude";
    if (low === "codex") return "Codex";
    if (low === "antigravity" || low === "agy") return "Antigravity";
    if (low === "dsh" || low === "dsh-tui") return "DeepSeek";
    if (low === "omp") return "OMP";
    if (low === "gemini") return "Gemini";
  }
  if (dim === "model") {
    return clean.split("/").pop() || clean;
  }
  return clean;
}

export interface SpendOverviewPanelProps {
  usage: AggregatedHostUsage;
  window: HostUsageWindow;
  onWindowChange: (next: HostUsageWindow) => void;
  /** Live session spend fallback when host Uniflo usage is unavailable. */
  fallbackCostUsd?: number;
  /** Compact density for the bottom-left status popover; full layout for Settings QuotasPane. */
  compact?: boolean;
}

/**
 * Herdr Pocket bespoke API Spend & Project Matrix panel.
 * Strictly separated from time-windowed OAuth subscriptions:
 * - Minimalist tabular hero spend figure + micro token counter
 * - Subtle rose-coral daily heat-grid with hover readout
 * - Sleek segmented proportion bar + 2-column project/tool/model micro-tiles
 */
export const SpendOverviewPanel = memo(function SpendOverviewPanel({
  usage,
  window,
  onWindowChange,
  fallbackCostUsd = 0,
  compact = false,
}: SpendOverviewPanelProps) {
  const [dimension, setDimension] = useState<SpendDimension>("project");
  const [hoveredDay, setHoveredDay] = useState<UsageRow | null>(null);

  const totalCost = usage.available ? usage.total.costUsd : fallbackCostUsd;
  const totalTokens = usage.available ? usage.total.input + usage.total.output : 0;

  const activeRows = useMemo(() => {
    const src =
      dimension === "project"
        ? usage.byProject
        : dimension === "harness"
          ? usage.byHarness
          : usage.byModel;
    return src.filter((r) => r.costUsd > 0 || r.input + r.output > 0);
  }, [dimension, usage.byHarness, usage.byModel, usage.byProject]);

  const maxTiles = compact ? COMPACT_MAX_TILES : FULL_MAX_TILES;
  const visibleRows = activeRows.slice(0, maxTiles);
  const rowSum = activeRows.reduce((s, r) => s + r.costUsd, 0) || totalCost;

  const heatCells = useMemo(() => {
    const cap = compact ? COMPACT_HEAT_CELLS : FULL_HEAT_CELLS;
    const list = usage.byDay.slice(-cap);
    const maxCost = list.reduce((m, r) => Math.max(m, r.costUsd), 0);
    return { list, maxCost };
  }, [compact, usage.byDay]);

  const activeDay = hoveredDay ?? heatCells.list.at(-1) ?? null;

  return (
    <div
      className={`spend-panel${compact ? " is-compact" : ""}`}
      data-testid={compact ? "qov-spend-panel" : "quotas-spend-panel"}
    >
      {/* Top hero strip: total spend + window tabs */}
      <div className="spend-head">
        <div className="spend-hero">
          <span className="spend-hero-val mono num" data-testid="spend-total-usd">
            {formatSpendUsd(totalCost)}
          </span>
          <span className="spend-hero-meta mono num">
            {usage.available
              ? `${formatCompactTokens(totalTokens)} tok · ${usage.total.sessions} 会话`
              : fallbackCostUsd > 0
                ? "当前会话"
                : usage.loading
                  ? "同步中…"
                  : "暂无花费"}
          </span>
        </div>
        <div className="spend-seg" role="tablist" aria-label="花费时间范围">
          {WINDOW_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={window === tab.id}
              className={`spend-seg-btn${window === tab.id ? " is-active" : ""}`}
              onClick={() => onWindowChange(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Tactile daily heat-grid */}
      {heatCells.list.length > 0 ? (
        <div className="spend-heat-block" data-testid="spend-heat-grid">
          <div className="spend-heat-bar">
            <span className="spend-heat-title">每日分布</span>
            {activeDay ? (
              <span className="spend-heat-readout mono num">
                {formatDayShort(activeDay.key)} · {formatSpendUsd(activeDay.costUsd)}
                {activeDay.input + activeDay.output > 0
                  ? ` · ${formatCompactTokens(activeDay.input + activeDay.output)}`
                  : ""}
              </span>
            ) : null}
          </div>
          <div className="spend-heat-cells" role="list" aria-label="每日花费格子">
            {heatCells.list.map((day) => {
              const lvl = heatLevel(day.costUsd, heatCells.maxCost);
              const isSelected = activeDay?.key === day.key;
              return (
                <button
                  key={day.key}
                  type="button"
                  role="listitem"
                  className={`spend-heat-cell lv-${lvl}${isSelected ? " is-active" : ""}`}
                  title={`${day.key} · ${formatSpendUsd(day.costUsd)} · ${day.sessions} 会话`}
                  aria-label={`${day.key} 花费 ${formatSpendUsd(day.costUsd)}`}
                  onMouseEnter={() => setHoveredDay(day)}
                  onFocus={() => setHoveredDay(day)}
                />
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Proportional distribution bar + 2-col project/harness/model micro-grid */}
      {visibleRows.length > 0 ? (
        <div className="spend-dist-block" data-testid="spend-project-map">
          <div className="spend-dist-head">
            <div className="spend-dim-tabs" role="tablist" aria-label="花费维度">
              {DIMENSION_TABS.map((dim) => (
                <button
                  key={dim.id}
                  type="button"
                  role="tab"
                  aria-selected={dimension === dim.id}
                  className={`spend-dim-btn${dimension === dim.id ? " is-active" : ""}`}
                  onClick={() => setDimension(dim.id)}
                >
                  {dim.label}
                </button>
              ))}
            </div>
            <span className="spend-dist-count mono num">{activeRows.length} 项</span>
          </div>

          <div className="spend-prop-bar" aria-hidden="true">
            {visibleRows.map((row, i) => {
              const pct = rowSum > 0 ? Math.max(3, (row.costUsd / rowSum) * 100) : 0;
              return (
                <span
                  key={row.key}
                  className={`spend-prop-seg slot-${i % PALETTE_SLOTS}`}
                  style={{ width: `${pct}%` }}
                  title={`${normalizeDisplayName(row.label, dimension)} · ${formatSpendUsd(row.costUsd)}`}
                />
              );
            })}
          </div>

          <div className="spend-tile-grid">
            {visibleRows.map((row, i) => {
              const sharePct = rowSum > 0 ? Math.round((row.costUsd / rowSum) * 100) : 0;
              const name = normalizeDisplayName(row.label, dimension);
              return (
                <div
                  key={row.key}
                  className="spend-tile"
                  title={`${row.label} · ${formatSpendUsd(row.costUsd)} · ${row.sessions} 会话`}
                >
                  <div className="spend-tile-top">
                    <span className={`spend-dot slot-${i % PALETTE_SLOTS}`} aria-hidden="true" />
                    <span className="spend-tile-name truncate">{name}</span>
                    <span className="spend-tile-cost mono num">{formatSpendUsd(row.costUsd)}</span>
                  </div>
                  <div className="spend-tile-bar">
                    <span
                      className={`spend-tile-fill slot-${i % PALETTE_SLOTS}`}
                      style={{ width: `${Math.max(4, sharePct)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : !usage.loading && totalCost <= 0 ? (
        <div className="spend-empty">当前窗口暂无 API 花费记录</div>
      ) : null}
    </div>
  );
});
