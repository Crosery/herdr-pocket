import { memo, useMemo, useState } from "react";
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  DatabaseZap,
  RefreshCw,
  Search,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  effectiveCacheWriteRatePerM,
  normalizeModelPricingKey,
  type ModelPricingCatalogSnapshot,
  type ModelPricingEntry,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketBadge, PocketButton, PocketInput, PocketSelect, type SelectOption } from "./PocketUI";
import {
  computeCacheDiscountPct,
  formatContextWindowShort,
  formatUsdPricePerM,
} from "../lib/quotaPoolHelpers";
import { relTime } from "../lib/store";

type PricingSortMode = "overall" | "coding" | "cache_discount" | "low_input";

const SORT_OPTIONS: readonly { id: PricingSortMode; label: string }[] = [
  { id: "overall", label: "综合榜" },
  { id: "coding", label: "编程榜" },
  { id: "cache_discount", label: "缓存省钱" },
  { id: "low_input", label: "低价优先" },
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
  onSyncUpstream,
}: ModelPricingLeaderboardViewProps) {
  const [query, setQuery] = useState("");
  const [selectedVendor, setSelectedVendor] = useState("all");
  const [sortMode, setSortMode] = useState<PricingSortMode>("overall");
  const [showAll, setShowAll] = useState(false);

  const normalizedActiveSet = useMemo(() => {
    const out = new Set<string>();
    for (const id of activeModelIds) {
      const k = normalizeModelPricingKey(id);
      if (k) out.add(k);
    }
    return out;
  }, [activeModelIds]);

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
      if (selectedVendor !== "all" && entry.vendor !== selectedVendor) return false;
      if (!needle) return true;
      return (
        entry.id.toLowerCase().includes(needle) ||
        entry.name.toLowerCase().includes(needle) ||
        entry.vendor.toLowerCase().includes(needle) ||
        vendorDisplayLabel(entry.vendor).toLowerCase().includes(needle)
      );
    });

    const sorted = [...list].sort((a, b) => {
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
  }, [catalog.entries, query, selectedVendor, sortMode]);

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
      {/* Sync status + manual refresh strip */}
      <div className="mpl-header">
        <div className="mpl-sync-info">
          <span className={`mpl-mode-dot is-${catalog.mode}`} aria-hidden="true" />
          <span className="mpl-sync-label truncate" data-testid="pricing-sync-status">
            {syncStatusLabel}
          </span>
          <span className="mpl-src-pills">
            <span className={`mpl-src-pill${mdSrc.ok ? " is-ok" : ""}`}>
              models.dev{mdSrc.ok ? ` ${mdSrc.count}` : ""}
            </span>
            <span className={`mpl-src-pill${orSrc.ok ? " is-ok" : ""}`}>
              OpenRouter{orSrc.ok ? ` ${orSrc.count}` : ""}
            </span>
          </span>
        </div>

        <PocketButton
          size="sm"
          variant="soft"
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

      {/* Filter & sort controls (100% Pocket primitives) */}
      <div className="mpl-controls">
        <div className="mpl-search-wrap">
          <Search size={13} className="mpl-search-ic" aria-hidden="true" />
          <PocketInput
            value={query}
            placeholder="搜索模型名或厂商…"
            aria-label="搜索模型价格与榜单"
            data-testid="pricing-search-input"
            className="mpl-search-input"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="mpl-vendor-wrap">
          <PocketSelect
            size="sm"
            ariaLabel="按厂商筛选模型"
            value={selectedVendor}
            options={vendorOptions}
            onValueChange={setSelectedVendor}
          />
        </div>

        <div className="mpl-sort-seg" role="tablist" aria-label="排序维度">
          {SORT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={sortMode === opt.id}
              className={`mpl-sort-btn${sortMode === opt.id ? " is-active" : ""}`}
              onClick={() => setSortMode(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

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
                const isUsed = normalizedActiveSet.has(entry.id.toLowerCase());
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
                      <span className={`mpl-rank-pill${rankVal <= 3 ? " is-top" : ""}`}>
                        {rankVal <= 99 ? rankVal : "—"}
                      </span>
                    </td>
                    <td className="mpl-cell-model">
                      <div className="mpl-model-main">
                        <span className="mpl-model-ic" aria-hidden="true">
                          <ModelBrandIcon model={entry.id} provider={entry.vendor} label={entry.name} size={14} />
                        </span>
                        <div className="mpl-model-copy">
                          <div className="mpl-model-name-row">
                            <span className="mpl-model-name truncate" title={`${entry.name} (${entry.id})`}>
                              {entry.name}
                            </span>
                            {isUsed ? (
                              <PocketBadge tone="mint" className="mpl-used-badge">
                                在用
                              </PocketBadge>
                            ) : null}
                          </div>
                          <div className="mpl-model-sub mono">
                            <span className="truncate">{entry.id}</span>
                            <span className="mpl-ctx-chip">
                              <Cpu size={9.5} aria-hidden="true" />
                              {formatContextWindowShort(entry.contextWindow)}
                            </span>
                            {entry.reasoning ? (
                              <span className="mpl-feat-chip" title="支持推理思考">
                                <Sparkles size={9.5} aria-hidden="true" />
                                推理
                              </span>
                            ) : null}
                            <span className="mpl-src-tag">{sourceDisplayLabel(entry.source)}</span>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="is-num mono num">{formatUsdPricePerM(entry.inputPerM)}</td>
                    <td className="is-num mono num">
                      <div className="mpl-cache-cell">
                        <span>{formatUsdPricePerM(entry.cacheReadPerM)}</span>
                        {discountPct !== null && discountPct >= 10 ? (
                          <span className="mpl-disc-pill" title={`缓存读省 ${discountPct}%`}>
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
                              <Award size={10} aria-hidden="true" />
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
                            <TrendingUp size={9.5} aria-hidden="true" />
                            {elo}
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
        <span className="mpl-foot-note">
          <DatabaseZap size={11} aria-hidden="true" />
          <span>单价单位：$/1M tokens · 同步后自动联动「API 花费与分布」实时估值与缓存净节省</span>
        </span>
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
          <span className="mpl-foot-count mono num">
            <CheckCircle2 size={11} aria-hidden="true" />
            {filteredEntries.length} 模型
          </span>
        )}
      </div>
    </div>
  );
});
