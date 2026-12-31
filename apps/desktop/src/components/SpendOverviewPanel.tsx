import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  ChevronRight,
  DatabaseZap,
  FolderGit2,
  HardDriveUpload,
  PiggyBank,
  Sparkles,
  Trophy,
} from "lucide-react";
import {
  computeAggregatedUsageAnalytics,
  effectiveCacheWriteRatePerM,
  type HostUsageWindow,
  type UsageRow,
  type UsageCacheBreakdown,
} from "@herdr-pocket/protocol";
import type { AggregatedHostUsage } from "../lib/hostUsageStore";
import {
  syncModelPricingFromUpstream,
  useModelPricingCatalog,
} from "../lib/modelPricingStore";
import {
  formatCompactTokenCount,
  formatContextWindowShort,
  formatUsdPricePerM,
} from "../lib/quotaPoolHelpers";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { ModelPricingLeaderboardView } from "./ModelPricingLeaderboardView";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

type SpendDimension = "project" | "harness" | "model" | "pricing";

const WINDOW_TABS: readonly { id: HostUsageWindow; label: string }[] = [
  { id: "24h", label: "今日" },
  { id: "7d", label: "7天" },
  { id: "30d", label: "30天" },
];

const COMPACT_DIMENSION_TABS: readonly { id: SpendDimension; label: string }[] = [
  { id: "project", label: "项目" },
  { id: "harness", label: "工具" },
  { id: "model", label: "模型" },
];

const FULL_DIMENSION_TABS: readonly { id: SpendDimension; label: string }[] = [
  { id: "project", label: "项目" },
  { id: "harness", label: "工具" },
  { id: "model", label: "模型" },
  { id: "pricing", label: "价格与榜单" },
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
  breakdown: UsageCacheBreakdown;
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

function renderFourSegStack(bd: UsageCacheBreakdown, className: string, testId?: string) {
  if (bd.totalTokens <= 0) return null;
  return (
    <div
      className={className}
      data-testid={testId}
      aria-label={`输入 ${bd.inputPct}%，缓存读 ${bd.cacheReadPct}%，缓存写 ${bd.cacheWritePct}%，输出 ${bd.outputPct}%`}
    >
      {bd.input > 0 ? <span className="spend-tok-seg is-input" style={{ width: `${bd.inputPct}%` }} /> : null}
      {bd.cacheRead > 0 ? (
        <span className="spend-tok-seg is-cache-read" style={{ width: `${bd.cacheReadPct}%` }} />
      ) : null}
      {bd.cacheWrite > 0 ? (
        <span className="spend-tok-seg is-cache-write" style={{ width: `${bd.cacheWritePct}%` }} />
      ) : null}
      {bd.output > 0 ? <span className="spend-tok-seg is-output" style={{ width: `${bd.outputPct}%` }} /> : null}
    </div>
  );
}

/**
 * Atmamis bespoke API Spend, Complete Cache Analytics & Live Pricing/Leaderboard panel.
 * Strictly separated from time-windowed OAuth subscriptions:
 * - Tabular hero spend figure + 4-segment cache token composition & net savings estimate
 * - Refined jewel-scale daily micro-square heat-grid with floating frosted-glass hover card
 * - Segmented proportion bar + 4-segment stacked-bar entity cards with reversible detail drawer
 * - Live upstream pricing & leaderboard tab synchronized with public models.dev / OpenRouter feeds
 */
export const SpendOverviewPanel = memo(function SpendOverviewPanel({
  usage,
  window,
  onWindowChange,
  fallbackCostUsd = 0,
  compact = false,
}: SpendOverviewPanelProps) {
  const [dimension, setDimension] = useState<SpendDimension>("project");
  const [expandedTileKey, setExpandedTileKey] = useState<string | null>(null);
  const [hoveredDay, setHoveredDay] = useState<{ row: UsageRow; anchorPx: number; topPx: number } | null>(null);
  const [hoveredEntity, setHoveredEntity] = useState<FloatingHoverDetail | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const heatStageRef = useRef<HTMLDivElement>(null);
  const distBlockRef = useRef<HTMLDivElement>(null);
  const lastLoadedUsageRef = useRef<AggregatedHostUsage | null>(null);
  const peakHeightRef = useRef<number>(0);
  const lastWidthRef = useRef<number>(0);
  const [latchedMinHeight, setLatchedMinHeight] = useState<number>(0);

  const { catalog, syncing: pricingSyncing, lastError: pricingError } = useModelPricingCatalog();

  const handleSyncPricing = useCallback(() => {
    void syncModelPricingFromUpstream();
  }, []);

  if (usage.available) {
    lastLoadedUsageRef.current = usage;
  }

  // Keep previous snapshot during both Frame-0 (`!anyLoaded && !loading`, before effect starts RPC)
  // AND active RPC fetch (`loading`), while still showing true empty state once `anyLoaded && !loading`.
  const isRefreshing =
    !usage.available && (usage.loading || !usage.anyLoaded) && Boolean(lastLoadedUsageRef.current);
  const displayUsage = isRefreshing ? lastLoadedUsageRef.current! : usage;

  const analytics = useMemo(
    () => computeAggregatedUsageAnalytics(displayUsage, catalog),
    [catalog, displayUsage],
  );

  const activeModelIds = useMemo(
    () => new Set(displayUsage.byModel.map((r) => r.key || r.label).filter(Boolean)),
    [displayUsage.byModel],
  );

  useEffect(() => {
    if (compact) return;
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const w = Math.round(el.getBoundingClientRect().width);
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
    if (compact || dimension === "pricing") return;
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
  }, [
    compact,
    dimension,
    displayUsage.byDay.length,
    displayUsage.byHarness.length,
    displayUsage.byModel.length,
    displayUsage.byProject.length,
    latchedMinHeight,
    window,
  ]);

  const preventFocusScroll = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
  }, []);

  const computeAnchoredPx = useCallback((el: HTMLElement, container: HTMLElement | null, fallbackPct: number) => {
    if (!container) return { anchorPx: 112, topPx: 0 };
    const cr = container.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (cr.width <= 0) return { anchorPx: Math.round((fallbackPct / 100) * 320), topPx: 0 };
    const cardHalf = Math.min(126, Math.max(92, cr.width * 0.26));
    const rawCenter = r.left - cr.left + r.width / 2;
    const clamped = Math.max(cardHalf, Math.min(cr.width - cardHalf, rawCenter));
    const topPx = Math.max(0, r.top - cr.top);
    return { anchorPx: Math.round(clamped), topPx: Math.round(topPx) };
  }, []);

  const totalCost = displayUsage.available ? analytics.total.estimatedCostUsd : fallbackCostUsd;
  const totalBd = analytics.total;
  const hasAnyTokens = displayUsage.available && totalBd.totalTokens > 0;
  const dimensionTabs = compact ? COMPACT_DIMENSION_TABS : FULL_DIMENSION_TABS;

  const activeRows = useMemo(() => {
    if (dimension === "pricing") return [];
    const src =
      dimension === "project"
        ? displayUsage.byProject
        : dimension === "harness"
          ? displayUsage.byHarness
          : displayUsage.byModel;
    return src.filter((r) => r.costUsd > 0 || r.input + r.output + r.cacheRead + r.cacheWrite > 0);
  }, [dimension, displayUsage.byHarness, displayUsage.byModel, displayUsage.byProject]);

  const breakdownMap = useMemo(() => {
    if (dimension === "project") return analytics.byProject;
    if (dimension === "harness") return analytics.byHarness;
    return analytics.byModel;
  }, [analytics.byHarness, analytics.byModel, analytics.byProject, dimension]);

  const effectiveRowCost = useCallback(
    (row: UsageRow) => breakdownMap.get(row.key)?.estimatedCostUsd ?? row.costUsd,
    [breakdownMap],
  );

  const maxTiles = compact ? COMPACT_MAX_TILES : FULL_MAX_TILES;
  const visibleRows = activeRows.slice(0, maxTiles);
  const rowSum = activeRows.reduce((s, r) => s + effectiveRowCost(r), 0) || totalCost;

  const heatCells = useMemo(() => {
    const cap = compact ? COMPACT_HEAT_CELLS : FULL_HEAT_CELLS;
    const list = displayUsage.byDay.slice(-cap);
    const maxCost = list.reduce((m, r) => Math.max(m, r.costUsd), 0);
    return { list, maxCost };
  }, [compact, displayUsage.byDay]);

  const latestDay = heatCells.list.at(-1) ?? null;
  const hoveredDayBd = hoveredDay ? analytics.byDay.get(hoveredDay.row.key) ?? null : null;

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
                ? `${window === "24h" ? "近 24h " : ""}API 折算估值（含缓存）· ${formatCompactTokenCount(totalBd.totalTokens)} tok · ${displayUsage.total.sessions} 会话`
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

      {/* Complete 4-segment Token Composition + Cache Hit Rate + Net Savings Strip */}
      {hasAnyTokens ? (
        <div className="spend-cache-strip" data-testid="spend-cache-summary">
          <div className="spend-cache-top">
            <div className="spend-cache-headline">
              <span className="spend-cache-rate-pill mono num" data-testid="spend-cache-hit-rate">
                <DatabaseZap size={11} aria-hidden="true" />
                <span>
                  缓存命中 {totalBd.cacheHitRatePct !== null ? `${totalBd.cacheHitRatePct.toFixed(1)}%` : "0.0%"}
                </span>
              </span>
              {totalBd.netCacheSavingsUsd !== null && totalBd.netCacheSavingsUsd > 0 ? (
                <span className="spend-cache-save-pill mono num" data-testid="spend-cache-savings">
                  <PiggyBank size={11} aria-hidden="true" />
                  <span>缓存净省 {formatSpendUsd(totalBd.netCacheSavingsUsd)}</span>
                </span>
              ) : null}
            </div>
            <span
              className={`spend-pricing-basis-pill${analytics.pricingBasis === "live" ? " is-live" : ""}`}
              data-testid="spend-pricing-basis"
            >
              <Sparkles size={10} aria-hidden="true" />
              <span>
                {analytics.pricingBasis === "live"
                  ? "实时上游价目"
                  : analytics.pricingBasis === "cached"
                    ? "缓存上游价目"
                    : "内置价目表"}
              </span>
            </span>
          </div>

          {renderFourSegStack(totalBd, "spend-tok-stack", "spend-token-stacked-bar")}

          <div className="spend-cache-grid" data-testid="spend-token-breakdown-grid">
            <div className="spend-cache-metric">
              <span className="spend-cache-metric-k">
                <i className="spend-tok-dot is-input" aria-hidden="true" />
                <ArrowDownToLine size={10} aria-hidden="true" />
                <span className="truncate">输入</span>
              </span>
              <span className="spend-cache-metric-v mono num" data-testid="spend-tok-input">
                <span>{formatCompactTokenCount(totalBd.input)}</span>
                <span className="spend-cache-metric-pct">{totalBd.inputPct.toFixed(0)}%</span>
              </span>
            </div>
            <div className="spend-cache-metric">
              <span className="spend-cache-metric-k">
                <i className="spend-tok-dot is-cache-read" aria-hidden="true" />
                <DatabaseZap size={10} aria-hidden="true" />
                <span className="truncate">缓存读</span>
              </span>
              <span className="spend-cache-metric-v mono num" data-testid="spend-tok-cache-read">
                <span>{formatCompactTokenCount(totalBd.cacheRead)}</span>
                <span className="spend-cache-metric-pct">{totalBd.cacheReadPct.toFixed(0)}%</span>
              </span>
            </div>
            <div className="spend-cache-metric">
              <span className="spend-cache-metric-k">
                <i className="spend-tok-dot is-cache-write" aria-hidden="true" />
                <HardDriveUpload size={10} aria-hidden="true" />
                <span className="truncate">缓存写</span>
              </span>
              <span className="spend-cache-metric-v mono num" data-testid="spend-tok-cache-write">
                <span>{formatCompactTokenCount(totalBd.cacheWrite)}</span>
                <span className="spend-cache-metric-pct">{totalBd.cacheWritePct.toFixed(0)}%</span>
              </span>
            </div>
            <div className="spend-cache-metric">
              <span className="spend-cache-metric-k">
                <i className="spend-tok-dot is-output" aria-hidden="true" />
                <ArrowUpFromLine size={10} aria-hidden="true" />
                <span className="truncate">输出</span>
              </span>
              <span className="spend-cache-metric-v mono num" data-testid="spend-tok-output">
                <span>{formatCompactTokenCount(totalBd.output)}</span>
                <span className="spend-cache-metric-pct">{totalBd.outputPct.toFixed(0)}%</span>
              </span>
            </div>
          </div>
        </div>
      ) : null}

      {/* Tactile jewel-scale daily heat-grid with real floating hover card */}
      {heatCells.list.length > 0 && dimension !== "pricing" ? (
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
                  <span>入 {formatCompactTokenCount(hoveredDay.row.input)}</span>
                  <span>缓读 {formatCompactTokenCount(hoveredDay.row.cacheRead)}</span>
                  <span>缓写 {formatCompactTokenCount(hoveredDay.row.cacheWrite)}</span>
                  <span>出 {formatCompactTokenCount(hoveredDay.row.output)}</span>
                  {hoveredDayBd?.cacheHitRatePct !== null && hoveredDayBd?.cacheHitRatePct !== undefined ? (
                    <span>命中 {hoveredDayBd.cacheHitRatePct.toFixed(1)}%</span>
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

      {/* Dimension tabs + either entity matrix or live pricing & leaderboard */}
      {visibleRows.length > 0 || dimension === "pricing" || !compact ? (
        <div
          ref={distBlockRef}
          className="spend-dist-block"
          data-testid="spend-project-map"
          onMouseLeave={() => setHoveredEntity(null)}
        >
          {hoveredEntity && dimension !== "pricing" ? (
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
                <span>入 {formatCompactTokenCount(hoveredEntity.breakdown.input)}</span>
                <span>缓读 {formatCompactTokenCount(hoveredEntity.breakdown.cacheRead)}</span>
                <span>缓写 {formatCompactTokenCount(hoveredEntity.breakdown.cacheWrite)}</span>
                <span>出 {formatCompactTokenCount(hoveredEntity.breakdown.output)}</span>
                {hoveredEntity.breakdown.cacheHitRatePct !== null ? (
                  <span>命中 {hoveredEntity.breakdown.cacheHitRatePct.toFixed(1)}%</span>
                ) : null}
                {hoveredEntity.breakdown.netCacheSavingsUsd !== null &&
                hoveredEntity.breakdown.netCacheSavingsUsd > 0 ? (
                  <span>省 {formatSpendUsd(hoveredEntity.breakdown.netCacheSavingsUsd)}</span>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="spend-dist-head">
            <div className="spend-dim-tabs" role="tablist" aria-label="花费维度">
              {dimensionTabs.map((dim) => (
                <button
                  key={dim.id}
                  type="button"
                  role="tab"
                  aria-selected={dimension === dim.id}
                  data-testid={`spend-dim-tab-${dim.id}`}
                  className={`spend-dim-btn${dimension === dim.id ? " is-active" : ""}`}
                  onMouseDown={preventFocusScroll}
                  onClick={() => {
                    setDimension(dim.id);
                    setHoveredEntity(null);
                    setExpandedTileKey(null);
                  }}
                >
                  {dim.id === "pricing" ? <Trophy size={11} aria-hidden="true" style={{ marginRight: 3, verticalAlign: "-1px" }} /> : null}
                  {dim.label}
                </button>
              ))}
            </div>
            <span className="spend-dist-count mono num">
              {dimension === "pricing" ? `${catalog.entries.length} 模型` : `${activeRows.length} 项`}
            </span>
          </div>

          {dimension === "pricing" && !compact ? (
            <ModelPricingLeaderboardView
              catalog={catalog}
              syncing={pricingSyncing}
              lastError={pricingError}
              activeModelIds={activeModelIds}
              onSyncUpstream={handleSyncPricing}
            />
          ) : visibleRows.length > 0 ? (
            <>
              <div className="spend-prop-stage">
                <div className="spend-prop-bar" aria-hidden="true">
                  {visibleRows.map((row, i) => {
                    const cost = effectiveRowCost(row);
                    const pct = rowSum > 0 ? Math.max(3, (cost / rowSum) * 100) : 0;
                    const sharePct = rowSum > 0 ? Math.round((cost / rowSum) * 100) : 0;
                    const name = normalizeDisplayName(row.label, dimension);
                    const bd = breakdownMap.get(row.key)!;
                    return (
                      <span
                        key={row.key}
                        className={`spend-prop-seg slot-${i % PALETTE_SLOTS}`}
                        style={{ width: `${pct}%` }}
                        onMouseEnter={(e) => {
                          const pos = computeAnchoredPx(
                            e.currentTarget,
                            distBlockRef.current,
                            ((i + 0.5) / visibleRows.length) * 100,
                          );
                          setHoveredEntity({
                            title: name,
                            cost: formatSpendUsd(cost),
                            sessions: row.sessions,
                            breakdown: bd,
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
                  const cost = effectiveRowCost(row);
                  const sharePct = rowSum > 0 ? Math.round((cost / rowSum) * 100) : 0;
                  const name = normalizeDisplayName(row.label, dimension);
                  const bd = breakdownMap.get(row.key)!;
                  const tileKey = `${dimension}:${row.key}`;
                  const isExpanded = !compact && expandedTileKey === tileKey;
                  const colAnchor = i % 2 === 0 ? 28 : 72;

                  return (
                    <div
                      key={row.key}
                      className={`spend-tile${!compact ? " is-expandable" : ""}${isExpanded ? " is-expanded" : ""}`}
                      data-testid="spend-entity-tile"
                      data-entity-key={row.key}
                      onClick={
                        !compact
                          ? () => setExpandedTileKey((cur) => (cur === tileKey ? null : tileKey))
                          : undefined
                      }
                      onMouseEnter={(e) => {
                        const pos = computeAnchoredPx(e.currentTarget, distBlockRef.current, colAnchor);
                        setHoveredEntity({
                          title: name,
                          cost: formatSpendUsd(cost),
                          sessions: row.sessions,
                          breakdown: bd,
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
                        <span className="spend-tile-cost mono num">{formatSpendUsd(cost)}</span>
                        {!compact ? (
                          isExpanded ? (
                            <ChevronDown size={11} aria-hidden="true" style={{ color: "var(--faint)", flex: "none" }} />
                          ) : (
                            <ChevronRight size={11} aria-hidden="true" style={{ color: "var(--faint)", flex: "none" }} />
                          )
                        ) : null}
                      </div>

                      {bd.totalTokens > 0 ? (
                        renderFourSegStack(bd, "spend-tile-stack", "spend-tile-token-bar")
                      ) : (
                        <div className="spend-tile-bar">
                          <span
                            className={`spend-tile-fill slot-${i % PALETTE_SLOTS}`}
                            style={{ width: `${Math.max(4, sharePct)}%` }}
                          />
                        </div>
                      )}

                      {bd.totalTokens > 0 ? (
                        <div className="spend-tile-sub mono num">
                          <span className="spend-tile-toks">
                            <span>入 {formatCompactTokenCount(bd.input)}</span>
                            <span>缓读 {formatCompactTokenCount(bd.cacheRead)}</span>
                            {!compact ? <span>缓写 {formatCompactTokenCount(bd.cacheWrite)}</span> : null}
                            <span>出 {formatCompactTokenCount(bd.output)}</span>
                          </span>
                          <span>
                            {bd.cacheHitRatePct !== null && bd.cacheHitRatePct > 0 ? (
                              <span className="spend-tile-hit">命中 {bd.cacheHitRatePct.toFixed(0)}%</span>
                            ) : null}
                            {!compact && bd.netCacheSavingsUsd !== null && bd.netCacheSavingsUsd > 0 ? (
                              <span className="spend-tile-save"> · 省 {formatSpendUsd(bd.netCacheSavingsUsd)}</span>
                            ) : null}
                          </span>
                        </div>
                      ) : null}

                      {isExpanded ? (
                        <div
                          className="spend-tile-detail mono num"
                          data-testid="spend-tile-detail"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="spend-tile-detail-grid">
                            <span className="spend-tile-detail-row">
                              <span>新输入</span>
                              <b>{bd.input.toLocaleString("en-US")}</b>
                            </span>
                            <span className="spend-tile-detail-row">
                              <span>缓存读取</span>
                              <b>{bd.cacheRead.toLocaleString("en-US")}</b>
                            </span>
                            <span className="spend-tile-detail-row">
                              <span>缓存写入</span>
                              <b>{bd.cacheWrite.toLocaleString("en-US")}</b>
                            </span>
                            <span className="spend-tile-detail-row">
                              <span>输出</span>
                              <b>{bd.output.toLocaleString("en-US")}</b>
                            </span>
                            <span className="spend-tile-detail-row">
                              <span>读缓存省</span>
                              <b>{formatSpendUsd(bd.cacheReadSavingsUsd)}</b>
                            </span>
                            <span className="spend-tile-detail-row">
                              <span>写缓存溢价</span>
                              <b>{formatSpendUsd(bd.cacheWritePremiumUsd)}</b>
                            </span>
                          </div>
                          {bd.matchedPrice ? (
                            <div className="spend-tile-rate-line">
                              <span>单价 $/1M:</span>
                              <span>入 {formatUsdPricePerM(bd.matchedPrice.inputPerM)}</span>
                              <span>缓读 {formatUsdPricePerM(bd.matchedPrice.cacheReadPerM)}</span>
                              <span>缓写 {formatUsdPricePerM(effectiveCacheWriteRatePerM(bd.matchedPrice))}</span>
                              <span>出 {formatUsdPricePerM(bd.matchedPrice.outputPerM)}</span>
                              <span>上下文 {formatContextWindowShort(bd.matchedPrice.contextWindow)}</span>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          ) : !usage.loading && totalCost <= 0 ? (
            <div className="spend-empty">当前窗口暂无 API 花费记录</div>
          ) : null}
        </div>
      ) : !usage.loading && totalCost <= 0 ? (
        <div className="spend-empty">当前窗口暂无 API 花费记录</div>
      ) : null}
    </div>
  );
});
