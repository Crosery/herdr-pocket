import { memo, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  effectiveCacheWriteRatePerM,
  normalizeModelPricingKey,
  resolveModelBrand,
  type ModelPricingCatalogSnapshot,
  type ModelPricingEntry,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketButton, PocketInput, PocketSelect, type SelectOption } from "./PocketUI";
import {
  computeCacheDiscountPct,
  formatContextWindowShort,
  formatUsdPricePerM,
} from "../lib/quotaPoolHelpers";
import { relTime } from "../lib/store";

export type PricingSortMode = "overall" | "coding" | "cache_discount" | "low_input" | "latest";
export type ModelCatalogFilterScope = "all" | "recent" | "local" | "used";

const SORT_OPTIONS: readonly { id: PricingSortMode; label: string }[] = [
  { id: "overall", label: "综合" },
  { id: "coding", label: "编程" },
  { id: "cache_discount", label: "省钱" },
  { id: "low_input", label: "低价" },
  { id: "latest", label: "最新发布" },
];

const VENDOR_LABELS: Readonly<Record<string, string>> = {
  all: "全部厂商",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  moonshot: "Moonshot",
  zhipu: "Zhipu",
  minimax: "MiniMax",
  xai: "xAI",
  mistral: "Mistral",
  xiaomi: "Xiaomi",
  meta: "Meta",
};

const DEFAULT_VISIBLE_ROWS = 20;

export interface ModelPricingLeaderboardViewProps {
  catalog: ModelPricingCatalogSnapshot;
  syncing: boolean;
  lastError: string | null;
  activeModelIds: ReadonlySet<string>;
  localAvailableModelIds?: ReadonlySet<string>;
  defaultSortMode?: PricingSortMode;
  filterScope?: ModelCatalogFilterScope;
  vendorOverride?: string;
  hideVendorSelect?: boolean;
  onSyncUpstream: () => void;
}

function vendorDisplayLabel(vendor: string): string {
  return VENDOR_LABELS[vendor.toLowerCase()] ?? vendor;
}

function sourceDisplayLabel(source: ModelPricingEntry["source"]): string {
  if (source === "models.dev") return "models.dev";
  if (source === "openrouter") return "OpenRouter";
  return "内置基线";
}

export const ModelPricingLeaderboardView = memo(function ModelPricingLeaderboardView({
  catalog,
  syncing,
  lastError,
  activeModelIds,
  localAvailableModelIds,
  defaultSortMode = "overall",
  filterScope = "all",
  vendorOverride,
  hideVendorSelect = false,
  onSyncUpstream,
}: ModelPricingLeaderboardViewProps) {
  const [query, setQuery] = useState("");
  const [selectedVendor, setSelectedVendor] = useState("all");
  const [sortMode, setSortMode] = useState<PricingSortMode>(defaultSortMode);
  const [showAll, setShowAll] = useState(false);

  const effectiveVendor = vendorOverride ?? selectedVendor;

  const normalizedActiveSet = useMemo(() => {
    const out = new Set<string>();
    for (const id of activeModelIds) {
      const k = normalizeModelPricingKey(id);
      if (k) out.add(k);
    }
    return out;
  }, [activeModelIds]);

  const normalizedLocalSet = useMemo(() => {
    const out = new Set<string>();
    if (!localAvailableModelIds) return out;
    for (const id of localAvailableModelIds) {
      const k = normalizeModelPricingKey(id);
      if (k) out.add(k);
    }
    return out;
  }, [localAvailableModelIds]);

  const vendorOptions = useMemo<SelectOption[]>(() => {
    const counts = new Map<string, number>();
    for (const e of catalog.entries) {
      counts.set(e.vendor, (counts.get(e.vendor) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return [
      { value: "all", label: `全部厂商 (${catalog.entries.length})` },
      ...sorted.map(([v, count]) => ({
        value: v,
        label: `${vendorDisplayLabel(v)} (${count})`,
      })),
    ];
  }, [catalog.entries]);

  const filteredEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = catalog.entries.filter((entry) => {
      if (effectiveVendor !== "all" && entry.vendor !== effectiveVendor) return false;
      const normKey = normalizeModelPricingKey(entry.id);
      if (filterScope === "used" && !normalizedActiveSet.has(normKey)) return false;
      if (filterScope === "local" && !normalizedLocalSet.has(normKey)) return false;
      if (filterScope === "recent" && !entry.releaseDate && (entry.leaderboard?.rank ?? 999) > 12) return false;
      if (!needle) return true;
      return (
        entry.id.toLowerCase().includes(needle) ||
        entry.name.toLowerCase().includes(needle) ||
        entry.vendor.toLowerCase().includes(needle) ||
        vendorDisplayLabel(entry.vendor).toLowerCase().includes(needle)
      );
    });

    const sorted = [...list].sort((a, b) => {
      if (sortMode === "latest") {
        const da = a.releaseDate ?? "";
        const db = b.releaseDate ?? "";
        if (da !== db) return db.localeCompare(da);
        const ra = a.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
        const rb = b.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return a.id.localeCompare(b.id);
      }
      if (sortMode === "coding") {
        const ca = b.leaderboard?.codingIndex ?? -1;
        const cb = a.leaderboard?.codingIndex ?? -1;
        if (ca !== cb) return ca - cb;
        return (b.leaderboard?.intelligenceIndex ?? -1) - (a.leaderboard?.intelligenceIndex ?? -1) || a.id.localeCompare(b.id);
      }
      if (sortMode === "cache_discount") {
        const da = computeCacheDiscountPct(a.inputPerM, a.cacheReadPerM) ?? -1;
        const db = computeCacheDiscountPct(b.inputPerM, b.cacheReadPerM) ?? -1;
        if (db !== da) return db - da;
        return a.inputPerM - b.inputPerM || a.id.localeCompare(b.id);
      }
      if (sortMode === "low_input") {
        const pa = a.inputPerM > 0 ? a.inputPerM : Number.MAX_SAFE_INTEGER;
        const pb = b.inputPerM > 0 ? b.inputPerM : Number.MAX_SAFE_INTEGER;
        if (pa !== pb) return pa - pb;
        return a.outputPerM - b.outputPerM || a.id.localeCompare(b.id);
      }
      const ra = a.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
      const rb = b.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return (b.leaderboard?.intelligenceIndex ?? -1) - (a.leaderboard?.intelligenceIndex ?? -1) || a.id.localeCompare(b.id);
    });
    return sorted;
  }, [catalog.entries, effectiveVendor, filterScope, normalizedActiveSet, normalizedLocalSet, query, sortMode]);

  const visibleEntries = showAll ? filteredEntries : filteredEntries.slice(0, DEFAULT_VISIBLE_ROWS);
  const mdSrc = catalog.sources["models.dev"];
  const orSrc = catalog.sources.openrouter;
  const syncStatusLabel =
    catalog.mode === "live" && catalog.syncedAt
      ? `实时同步于 ${relTime(catalog.syncedAt)}`
      : catalog.mode === "cached" && catalog.syncedAt
        ? `本地缓存 · ${relTime(catalog.syncedAt)}`
        : "离线内置价目与榜单";

  return (
    <div className="mpl-root" data-testid="model-pricing-leaderboard">
      {/* Single-row calm filter, sort & upstream sync bar */}
      <div className="mpl-controls">
        <div className="mpl-search-wrap">
          <Search size={13} className="mpl-search-ic" aria-hidden="true" />
          <PocketInput
            value={query}
            placeholder="搜索模型或厂商…"
            aria-label="搜索模型价格与榜单"
            data-testid="pricing-search-input"
            className="mpl-search-input"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {!hideVendorSelect ? (
          <div className="mpl-vendor-wrap">
            <PocketSelect
              size="sm"
              ariaLabel="按厂商筛选模型"
              value={effectiveVendor}
              options={vendorOptions}
              onValueChange={setSelectedVendor}
            />
          </div>
        ) : null}

        <div className="mpl-sort-seg" role="tablist" aria-label="排序维度">
          {SORT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={sortMode === opt.id}
              data-testid={`pricing-sort-${opt.id}`}
              className={`mpl-sort-btn${sortMode === opt.id ? " is-active" : ""}`}
              onClick={() => setSortMode(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <PocketButton
          size="sm"
          variant="ghost"
          className="mpl-sync-btn"
          data-testid="pricing-sync-upstream-btn"
          disabled={syncing}
          onClick={onSyncUpstream}
        >
          <RefreshCw size={12} className={syncing ? "spin" : ""} />
          <span>{syncing ? "同步中…" : "同步上游"}</span>
        </PocketButton>
      </div>

      {lastError ? (
        <div className="mpl-notice is-warn" data-testid="pricing-sync-notice" role="status">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{lastError}</span>
        </div>
      ) : null}

      {/* Fixed-layout structured pricing & leaderboard table */}
      {visibleEntries.length > 0 ? (
        <div className="mpl-table-wrap">
          <table className="mpl-table" data-testid="pricing-leaderboard-table">
            <colgroup>
              <col className="mpl-col-rank" />
              <col className="mpl-col-model" />
              <col className="mpl-col-price" />
              <col className="mpl-col-price" />
              <col className="mpl-col-price" />
              <col className="mpl-col-price" />
              <col className="mpl-col-score" />
            </colgroup>
            <thead>
              <tr>
                <th>#</th>
                <th>模型 / 上下文</th>
                <th className="is-num">输入</th>
                <th className="is-num">缓存读</th>
                <th className="is-num">缓存写</th>
                <th className="is-num">输出</th>
                <th className="is-num">综合 / 编程</th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((entry, idx) => {
                const normKey = normalizeModelPricingKey(entry.id);
                const isUsed = normalizedActiveSet.has(normKey);
                const isLocal = normalizedLocalSet.has(normKey);
                const brandId = resolveModelBrand(entry.id, { provider: entry.vendor, label: entry.name }) ?? undefined;
                const discountPct = computeCacheDiscountPct(entry.inputPerM, entry.cacheReadPerM);
                const effCacheWrite =
                  entry.cacheWritePerM !== null
                    ? entry.cacheWritePerM
                    : entry.vendor === "anthropic"
                      ? effectiveCacheWriteRatePerM(entry)
                      : null;
                const intel = entry.leaderboard?.intelligenceIndex ?? null;
                const coding = entry.leaderboard?.codingIndex ?? null;
                const elo = entry.leaderboard?.arenaElo ?? null;
                const rankVal = entry.leaderboard?.rank ?? idx + 1;

                return (
                  <tr
                    key={entry.id}
                    className={`mpl-row${isUsed ? " is-used" : ""}`}
                    data-testid="pricing-model-row"
                    data-model-id={entry.id}
                  >
                    <td className="mpl-cell-rank mono num">
                      <span className={`mpl-rank-num${rankVal <= 3 ? " is-top" : ""}`}>
                        {rankVal <= 99 ? rankVal : "—"}
                      </span>
                    </td>
                    <td className="mpl-cell-model">
                      <div className="mpl-model-main">
                        <span
                          className="mpl-model-ic sf-vendor-icon-chip"
                          data-brand={brandId}
                          aria-hidden="true"
                        >
                          <ModelBrandIcon model={entry.id} provider={entry.vendor} label={entry.name} size={14} />
                        </span>
                        <div className="mpl-model-copy">
                          <div className="mpl-model-name-row">
                            <span className="mpl-model-name truncate" title={`${entry.name} (${entry.id})`}>
                              {entry.name}
                            </span>
                            {isUsed ? (
                              <span className="mpl-used-badge">在用</span>
                            ) : null}
                            {isLocal ? (
                              <span className="mpl-local-badge" data-testid="pricing-local-badge">
                                本机可用
                              </span>
                            ) : null}
                          </div>
                          <div className="mpl-model-sub mono" title={`数据来源：${sourceDisplayLabel(entry.source)}`}>
                            <span className="truncate">{entry.id}</span>
                            <span className="mpl-meta-sep" aria-hidden="true">·</span>
                            <span className="mpl-meta-item">{formatContextWindowShort(entry.contextWindow)}</span>
                            {entry.releaseDate ? (
                              <>
                                <span className="mpl-meta-sep" aria-hidden="true">·</span>
                                <span className="mpl-meta-item">{entry.releaseDate}</span>
                              </>
                            ) : null}
                            {entry.reasoning ? (
                              <>
                                <span className="mpl-meta-sep" aria-hidden="true">·</span>
                                <span className="mpl-meta-item">推理</span>
                              </>
                            ) : null}
                            {catalog.mode !== "builtin" && entry.source !== "builtin" ? (
                              <>
                                <span className="mpl-meta-sep" aria-hidden="true">·</span>
                                <span className="mpl-meta-item">{sourceDisplayLabel(entry.source)}</span>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="is-num mono num">{formatUsdPricePerM(entry.inputPerM)}</td>
                    <td className="is-num mono num">
                      <div className="mpl-cache-cell">
                        <span>{formatUsdPricePerM(entry.cacheReadPerM)}</span>
                        {discountPct !== null && discountPct >= 10 ? (
                          <span className="mpl-disc-text" title={`缓存读省 ${discountPct}%`}>
                            -{discountPct}%
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="is-num mono num">{formatUsdPricePerM(effCacheWrite)}</td>
                    <td className="is-num mono num">{formatUsdPricePerM(entry.outputPerM)}</td>
                    <td className="is-num mono num">
                      <div className="mpl-score-cell">
                        <div className="mpl-score-nums">
                          {intel !== null ? (
                            <span className="mpl-score-primary" title="综合智能指数">
                              {Math.round(intel)}
                            </span>
                          ) : (
                            <span className="mpl-score-muted">—</span>
                          )}
                          {coding !== null ? (
                            <span className="mpl-score-coding" title="编程 Agent 指数">
                              / {Math.round(coding)}
                            </span>
                          ) : null}
                        </div>
                        {elo !== null ? (
                          <span className="mpl-elo-tag" title="Arena Elo">
                            Elo {elo}
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mpl-empty">未找到匹配的模型条目</div>
      )}

      <div className="mpl-foot">
        <div className="mpl-foot-meta">
          <span className={`mpl-mode-dot is-${catalog.mode}`} aria-hidden="true" />
          <span data-testid="pricing-sync-status">{syncStatusLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="mono">
            models.dev{mdSrc.ok ? ` ${mdSrc.count}` : ""} / OpenRouter{orSrc.ok ? ` ${orSrc.count}` : ""}
          </span>
          <span aria-hidden="true">·</span>
          <span>单位 $/1M tok</span>
        </div>
        {filteredEntries.length > DEFAULT_VISIBLE_ROWS ? (
          <button
            type="button"
            className="mpl-expand-btn"
            data-testid="pricing-toggle-all-btn"
            onClick={() => setShowAll((v) => !v)}
          >
            {showAll ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>
              {showAll
                ? `收起至前 ${DEFAULT_VISIBLE_ROWS} 项`
                : `展开全部 ${filteredEntries.length} 项`}
            </span>
          </button>
        ) : (
          <span className="mpl-foot-count mono num">{filteredEntries.length} 模型</span>
        )}
      </div>
    </div>
  );
});
