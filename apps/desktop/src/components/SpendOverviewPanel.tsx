import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FolderGit2 } from "lucide-react";
import type { HostUsageWindow, UsageRow } from "@herdr-pocket/protocol";
import type { AggregatedHostUsage } from "../lib/hostUsageStore";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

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

/** Curated harmonious Pocket palette slots for segmented bars & project tiles. */
const PALETTE_SLOTS = 6;
/** Compact heat-grid cell count in popover vs settings view. */
const COMPACT_HEAT_CELLS = 14;
const FULL_HEAT_CELLS = 28;
/** Max entity tiles rendered per mode to keep layout calm and scannable. */
const COMPACT_MAX_TILES = 4;
const FULL_MAX_TILES = 8;

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function formatSpendUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost >= 1000) return `$${Math.round(cost).toLocaleString("en-US")}`;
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

function formatDayLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!m) return key;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const wd = WEEKDAY_CN[dt.getDay()] ?? "";
  return `${Number(m[2])}月${Number(m[3])}日${wd ? ` ${wd}` : ""}`;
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

function renderDimensionIcon(row: UsageRow, dim: SpendDimension, slotIdx: number) {
  if (dim === "harness") {
    return (
      <span className="spend-tile-ic is-brand" aria-hidden="true">
        <VendorIcon harness={row.key} isShell={false} size={14} />
      </span>
    );
  }
  if (dim === "model") {
    return (
      <span className="spend-tile-ic is-brand" aria-hidden="true">
        <ModelBrandIcon model={row.key} label={row.label} size={14} />
      </span>
    );
  }
  return (
    <span className={`spend-tile-ic slot-${slotIdx % PALETTE_SLOTS}`} aria-hidden="true">
      <FolderGit2 size={12.5} />
    </span>
  );
}

interface FloatingHoverDetail {
  title: string;
  cost: string;
  sessions: number;
  input: number;
  output: number;
  cacheRead: number;
  sharePct?: number;
  /** Exact horizontal pixel center relative to the stage container (clamped inside stage bounds). */
  anchorPx: number;
  /** Exact vertical top offset relative to the stage container. */
  topPx?: number;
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
 * - Refined jewel-scale daily micro-square heat-grid with a real floating frosted-glass hover card
 * - Sleek segmented proportion bar + icon-equipped 2-column project/tool/model micro-tiles
 */
export const SpendOverviewPanel = memo(function SpendOverviewPanel({
  usage,
  window,
  onWindowChange,
  fallbackCostUsd = 0,
  compact = false,
}: SpendOverviewPanelProps) {
  const [dimension, setDimension] = useState<SpendDimension>("project");
  const [hoveredDay, setHoveredDay] = useState<{ row: UsageRow; anchorPx: number; topPx: number } | null>(null);
  const [hoveredEntity, setHoveredEntity] = useState<FloatingHoverDetail | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const heatStageRef = useRef<HTMLDivElement>(null);
  const distBlockRef = useRef<HTMLDivElement>(null);
  const lastLoadedUsageRef = useRef<AggregatedHostUsage | null>(null);
  const peakHeightRef = useRef<number>(0);
  const lastWidthRef = useRef<number>(0);
  const [latchedMinHeight, setLatchedMinHeight] = useState<number>(0);

  if (usage.available) {
    lastLoadedUsageRef.current = usage;
  }

  // Keep previous snapshot during both Frame-0 (`!anyLoaded && !loading`, before effect starts RPC)
  // AND active RPC fetch (`loading`), while still showing true empty state once `anyLoaded && !loading`.
  const isRefreshing =
    !usage.available && (usage.loading || !usage.anyLoaded) && Boolean(lastLoadedUsageRef.current);
  const displayUsage = isRefreshing ? lastLoadedUsageRef.current! : usage;

  useEffect(() => {
    if (compact) return;
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      if (w > 0 && lastWidthRef.current > 0 && Math.abs(w - lastWidthRef.current) > 2) {
        lastWidthRef.current = w;
        peakHeightRef.current = 0;
        setLatchedMinHeight(0);
      } else if (w > 0 && lastWidthRef.current === 0) {
        lastWidthRef.current = w;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);

  useIsomorphicLayoutEffect(() => {
    if (compact) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const w = Math.round(rect.width);
    if (w > 0 && lastWidthRef.current > 0 && Math.abs(w - lastWidthRef.current) > 2) {
      lastWidthRef.current = w;
      peakHeightRef.current = 0;
      setLatchedMinHeight(0);
      return;
    }
    if (w > 0 && lastWidthRef.current === 0) {
      lastWidthRef.current = w;
    }
    const h = Math.ceil(rect.height);
    if (h > peakHeightRef.current) {
      peakHeightRef.current = h;
      setLatchedMinHeight(h);
    }
  }, [compact, dimension, displayUsage.byDay.length, displayUsage.byHarness.length, displayUsage.byModel.length, displayUsage.byProject.length, latchedMinHeight, window]);

  const preventFocusScroll = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
  }, []);

  const computeAnchoredPx = useCallback((el: HTMLElement, container: HTMLElement | null, fallbackPct: number) => {
    if (!container) return { anchorPx: 112, topPx: 0 };
    const cr = container.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (cr.width <= 0) return { anchorPx: Math.round((fallbackPct / 100) * 320), topPx: 0 };
    const cardHalf = Math.min(116, Math.max(88, cr.width * 0.25));
    const rawCenter = r.left - cr.left + r.width / 2;
    const clamped = Math.max(cardHalf, Math.min(cr.width - cardHalf, rawCenter));
    const topPx = Math.max(0, r.top - cr.top);
    return { anchorPx: Math.round(clamped), topPx: Math.round(topPx) };
  }, []);

  const totalCost = displayUsage.available ? displayUsage.total.costUsd : fallbackCostUsd;
  const totalTokens = displayUsage.available ? displayUsage.total.input + displayUsage.total.output : 0;

  const activeRows = useMemo(() => {
    const src =
      dimension === "project"
        ? displayUsage.byProject
        : dimension === "harness"
          ? displayUsage.byHarness
          : displayUsage.byModel;
    return src.filter((r) => r.costUsd > 0 || r.input + r.output > 0);
  }, [dimension, displayUsage.byHarness, displayUsage.byModel, displayUsage.byProject]);

  const maxTiles = compact ? COMPACT_MAX_TILES : FULL_MAX_TILES;
  const visibleRows = activeRows.slice(0, maxTiles);
  const rowSum = activeRows.reduce((s, r) => s + r.costUsd, 0) || totalCost;

  const heatCells = useMemo(() => {
    const cap = compact ? COMPACT_HEAT_CELLS : FULL_HEAT_CELLS;
    const list = displayUsage.byDay.slice(-cap);
    const maxCost = list.reduce((m, r) => Math.max(m, r.costUsd), 0);
    return { list, maxCost };
  }, [compact, displayUsage.byDay]);

  const latestDay = heatCells.list.at(-1) ?? null;

  return (
    <div
      ref={panelRef}
      className={`spend-panel${compact ? " is-compact" : ""}${isRefreshing ? " is-refreshing" : ""}`}
      data-testid={compact ? "qov-spend-panel" : "quotas-spend-panel"}
      style={!compact && latchedMinHeight > 0 ? { minHeight: `${latchedMinHeight}px` } : undefined}
    >
      {/* Top hero strip: total spend + window tabs */}
      <div className="spend-head">
        <div className="spend-hero">
          <span className="spend-hero-val mono num" data-testid="spend-total-usd">
            {formatSpendUsd(totalCost)}
          </span>
          <span className="spend-hero-meta mono num">
            {isRefreshing
              ? "同步中…"
              : displayUsage.available
                ? `${window === "24h" ? "近 24h " : ""}API 折算估值（含订阅缓存）· ${formatCompactTokens(totalTokens)} tok · ${displayUsage.total.sessions} 会话`
                : fallbackCostUsd > 0
                  ? "当前会话折算估值"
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
              onMouseDown={preventFocusScroll}
              onClick={() => onWindowChange(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Tactile jewel-scale daily heat-grid with real floating hover card */}
      {heatCells.list.length > 0 ? (
        <div
          className="spend-heat-block"
          data-testid="spend-heat-grid"
          onMouseLeave={() => setHoveredDay(null)}
        >
          <div className="spend-heat-bar">
            <span className="spend-heat-title">
              每日分布{latestDay ? ` · 近日 ${formatSpendUsd(latestDay.costUsd)}` : ""}
            </span>
            <span className="spend-heat-legend" aria-hidden="true">
              <span>少</span>
              <i className="spend-leg-dot lv-0" />
              <i className="spend-leg-dot lv-1" />
              <i className="spend-leg-dot lv-2" />
              <i className="spend-leg-dot lv-3" />
              <i className="spend-leg-dot lv-4" />
              <span>多</span>
            </span>
          </div>

          <div ref={heatStageRef} className="spend-heat-stage">
            {hoveredDay ? (
              <div
                className="spend-hover-card"
                role="tooltip"
                data-testid="spend-hover-card"
                style={{
                  left: `${hoveredDay.anchorPx}px`,
                  bottom: `calc(100% - ${hoveredDay.topPx}px + 8px)`,
                }}
              >
                <div className="spend-hover-top">
                  <span className="spend-hover-title">{formatDayLabel(hoveredDay.row.key)}</span>
                  <span className="spend-hover-cost mono num">{formatSpendUsd(hoveredDay.row.costUsd)}</span>
                </div>
                <div className="spend-hover-meta mono num">
                  <span>{hoveredDay.row.sessions} 会话</span>
                  <span>入 {formatCompactTokens(hoveredDay.row.input)}</span>
                  <span>出 {formatCompactTokens(hoveredDay.row.output)}</span>
                  {hoveredDay.row.cacheRead > 0 ? (
                    <span>缓存 {formatCompactTokens(hoveredDay.row.cacheRead)}</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="spend-heat-cells" role="list" aria-label="每日花费格子">
              {heatCells.list.map((day, idx) => {
                const lvl = heatLevel(day.costUsd, heatCells.maxCost);
                const isHovered = hoveredDay?.row.key === day.key;
                const colIdx = idx % 14;
                const fallbackPct = ((colIdx + 0.5) / Math.min(14, heatCells.list.length)) * 100;
                const openDayHover = (el: HTMLElement) => {
                  const pos = computeAnchoredPx(el, heatStageRef.current, fallbackPct);
                  setHoveredDay({ row: day, anchorPx: pos.anchorPx, topPx: pos.topPx });
                };
                return (
                  <button
                    key={day.key}
                    type="button"
                    role="listitem"
                    className={`spend-heat-cell lv-${lvl}${isHovered ? " is-active" : ""}`}
                    aria-label={`${formatDayLabel(day.key)} 花费 ${formatSpendUsd(day.costUsd)}`}
                    onMouseDown={preventFocusScroll}
                    onMouseEnter={(e) => openDayHover(e.currentTarget)}
                    onFocus={(e) => openDayHover(e.currentTarget)}
                    onBlur={() => setHoveredDay((cur) => (cur?.row.key === day.key ? null : cur))}
                  />
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* Proportional distribution bar + icon-equipped 2-col project/harness/model micro-grid */}
      {visibleRows.length > 0 ? (
        <div
          ref={distBlockRef}
          className="spend-dist-block"
          data-testid="spend-project-map"
          onMouseLeave={() => setHoveredEntity(null)}
        >
          {hoveredEntity ? (
            <div
              className="spend-hover-card is-entity"
              role="tooltip"
              data-testid="spend-entity-hover-card"
              style={{
                left: `${hoveredEntity.anchorPx}px`,
                bottom: `calc(100% - ${hoveredEntity.topPx ?? 0}px + 8px)`,
              }}
            >
              <div className="spend-hover-top">
                <span className="spend-hover-title truncate">{hoveredEntity.title}</span>
                <span className="spend-hover-cost mono num">
                  {hoveredEntity.cost}
                  {hoveredEntity.sharePct !== undefined ? ` · ${hoveredEntity.sharePct}%` : ""}
                </span>
              </div>
              <div className="spend-hover-meta mono num">
                <span>{hoveredEntity.sessions} 会话</span>
                <span>入 {formatCompactTokens(hoveredEntity.input)}</span>
                <span>出 {formatCompactTokens(hoveredEntity.output)}</span>
              </div>
            </div>
          ) : null}
          <div className="spend-dist-head">
            <div className="spend-dim-tabs" role="tablist" aria-label="花费维度">
              {DIMENSION_TABS.map((dim) => (
                <button
                  key={dim.id}
                  type="button"
                  role="tab"
                  aria-selected={dimension === dim.id}
                  className={`spend-dim-btn${dimension === dim.id ? " is-active" : ""}`}
                  onMouseDown={preventFocusScroll}
                  onClick={() => {
                    setDimension(dim.id);
                    setHoveredEntity(null);
                  }}
                >
                  {dim.label}
                </button>
              ))}
            </div>
            <span className="spend-dist-count mono num">{activeRows.length} 项</span>
          </div>

          <div className="spend-prop-stage">
            <div className="spend-prop-bar" aria-hidden="true">
              {visibleRows.map((row, i) => {
                const pct = rowSum > 0 ? Math.max(3, (row.costUsd / rowSum) * 100) : 0;
                const sharePct = rowSum > 0 ? Math.round((row.costUsd / rowSum) * 100) : 0;
                const name = normalizeDisplayName(row.label, dimension);
                return (
                  <span
                    key={row.key}
                    className={`spend-prop-seg slot-${i % PALETTE_SLOTS}`}
                    style={{ width: `${pct}%` }}
                    onMouseEnter={(e) => {
                      const pos = computeAnchoredPx(e.currentTarget, distBlockRef.current, ((i + 0.5) / visibleRows.length) * 100);
                      setHoveredEntity({
                        title: name,
                        cost: formatSpendUsd(row.costUsd),
                        sessions: row.sessions,
                        input: row.input,
                        output: row.output,
                        cacheRead: row.cacheRead,
                        sharePct,
                        anchorPx: pos.anchorPx,
                        topPx: pos.topPx,
                      });
                    }}
                  />
                );
              })}
            </div>
          </div>

          <div className="spend-tile-grid">
            {visibleRows.map((row, i) => {
              const sharePct = rowSum > 0 ? Math.round((row.costUsd / rowSum) * 100) : 0;
              const name = normalizeDisplayName(row.label, dimension);
              const colAnchor = i % 2 === 0 ? 28 : 72;
              return (
                <div
                  key={row.key}
                  className="spend-tile"
                  onMouseEnter={(e) => {
                    const pos = computeAnchoredPx(e.currentTarget, distBlockRef.current, colAnchor);
                    setHoveredEntity({
                      title: name,
                      cost: formatSpendUsd(row.costUsd),
                      sessions: row.sessions,
                      input: row.input,
                      output: row.output,
                      cacheRead: row.cacheRead,
                      sharePct,
                      anchorPx: pos.anchorPx,
                      topPx: pos.topPx,
                    });
                  }}
                >
                  <div className="spend-tile-top">
                    {renderDimensionIcon(row, dimension, i)}
                    <span className="spend-tile-name truncate">{name}</span>
                    <span className="spend-tile-share mono num">{sharePct}%</span>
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
