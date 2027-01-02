/**
 * Tab 3 (`模型动态`) for QuotasPane.
 * Combines live public upstream pricing/releases (`modelPricingStore`), local connected-host
 * ACP model availability (`acpCatalogClient`), and 7-day active usage (`hostUsageStore`).
 */

import { useEffect, useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import {
  normalizeModelPricingKey,
  resolveModelBrand,
  type ModelPricingEntry,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "../ModelBrandIcon";
import {
  ModelPricingLeaderboardView,
  type ModelCatalogFilterScope,
} from "../ModelPricingLeaderboardView";
import {
  fetchAcpHarnesses,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  useAcpCatalogCacheVersion,
} from "../../lib/assistant";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import {
  syncModelPricingFromUpstream,
  useModelPricingCatalog,
} from "../../lib/modelPricingStore";
import {
  formatContextWindowShort,
  formatUsdPricePerM,
} from "../../lib/quotaPoolHelpers";

const RECENT_STRIP_MAX_ITEMS = 6;

const SCOPE_PILLS: readonly { id: ModelCatalogFilterScope; label: string }[] = [
  { id: "all", label: "全部模型" },
  { id: "recent", label: "近期发布" },
  { id: "local", label: "本机可用" },
  { id: "used", label: "近7天在用" },
];

const VENDOR_FILTER_ORDER: readonly { id: string; label: string; brand: string }[] = [
  { id: "anthropic", label: "Anthropic", brand: "claude" },
  { id: "openai", label: "OpenAI", brand: "openai" },
  { id: "google", label: "Google", brand: "gemini" },
  { id: "deepseek", label: "DeepSeek", brand: "deepseek" },
  { id: "qwen", label: "Qwen", brand: "qwen" },
  { id: "moonshot", label: "Kimi", brand: "kimi" },
  { id: "zhipu", label: "智谱 GLM", brand: "zhipu" },
  { id: "minimax", label: "MiniMax", brand: "minimax" },
  { id: "xai", label: "xAI", brand: "xai" },
  { id: "mistral", label: "Mistral", brand: "mistral" },
];

export interface QuotasModelUpdatesTabProps {
  usageHosts: readonly HostQuotaTarget[];
  recentUsedModelIds: ReadonlySet<string>;
}

function selectRecentHighlights(entries: readonly ModelPricingEntry[]): ModelPricingEntry[] {
  const dated = entries
    .filter((e) => typeof e.releaseDate === "string" && e.releaseDate.trim().length > 0)
    .sort(
      (a, b) =>
        (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
        (a.leaderboard?.rank ?? 999) - (b.leaderboard?.rank ?? 999),
    );
  if (dated.length >= RECENT_STRIP_MAX_ITEMS) {
    return dated.slice(0, RECENT_STRIP_MAX_ITEMS);
  }
  const seen = new Set(dated.map((e) => e.id));
  const rankedFallback = [...entries]
    .filter((e) => !seen.has(e.id))
    .sort(
      (a, b) =>
        (a.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER) -
          (b.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER) ||
        (b.leaderboard?.intelligenceIndex ?? -1) - (a.leaderboard?.intelligenceIndex ?? -1),
    );
  return [...dated, ...rankedFallback].slice(0, RECENT_STRIP_MAX_ITEMS);
}

export function QuotasModelUpdatesTab({
  usageHosts,
  recentUsedModelIds,
}: QuotasModelUpdatesTabProps) {
  const { catalog, syncing, lastError } = useModelPricingCatalog();
  const acpCacheVersion = useAcpCatalogCacheVersion();
  const [scope, setScope] = useState<ModelCatalogFilterScope>("all");
  const [selectedVendor, setSelectedVendor] = useState("all");

  // Warm local ACP harness model lists once when hosts are online and cache is cold.
  useEffect(() => {
    const primaryHost = usageHosts[0];
    if (!primaryHost) return;
    const cached = getCachedAcpHarnesses(primaryHost.id);
    if (cached.length === 0) {
      void fetchAcpHarnesses(primaryHost.id, false).catch(() => undefined);
    }
  }, [usageHosts]);

  const localAvailableModelIds = useMemo(() => {
    const set = new Set<string>();
    const hostIds = usageHosts.length > 0 ? usageHosts.map((h) => h.id) : [undefined];
    for (const hid of hostIds) {
      const harnesses = getCachedAcpHarnesses(hid);
      for (const h of harnesses) {
        if (!h.available) continue;
        for (const m of h.models ?? []) {
          const k = normalizeModelPricingKey(m.id);
          if (k) set.add(k);
        }
      }
      const modelsMap = getCachedAcpModelsMap(hid);
      for (const list of Object.values(modelsMap)) {
        for (const m of list ?? []) {
          const k = normalizeModelPricingKey(m.id);
          if (k) set.add(k);
        }
      }
    }
    return set;
  }, [acpCacheVersion, usageHosts]);

  const normalizedUsedSet = useMemo(() => {
    const set = new Set<string>();
    for (const id of recentUsedModelIds) {
      const k = normalizeModelPricingKey(id);
      if (k) set.add(k);
    }
    return set;
  }, [recentUsedModelIds]);

  const vendorCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of catalog.entries) {
      counts.set(e.vendor, (counts.get(e.vendor) ?? 0) + 1);
    }
    return counts;
  }, [catalog.entries]);

  const visibleVendorChips = useMemo(
    () => VENDOR_FILTER_ORDER.filter((v) => (vendorCounts.get(v.id) ?? 0) > 0),
    [vendorCounts],
  );

  const recentHighlights = useMemo(
    () => selectRecentHighlights(catalog.entries),
    [catalog.entries],
  );

  const scopeCounts = useMemo(() => {
    let recent = 0;
    let local = 0;
    let used = 0;
    for (const e of catalog.entries) {
      const k = normalizeModelPricingKey(e.id);
      if (e.releaseDate || (e.leaderboard?.rank ?? 999) <= 12) recent += 1;
      if (localAvailableModelIds.has(k)) local += 1;
      if (normalizedUsedSet.has(k)) used += 1;
    }
    return { all: catalog.entries.length, recent, local, used };
  }, [catalog.entries, localAvailableModelIds, normalizedUsedSet]);

  return (
    <div className="sf-quotas-tab-panel sf-models-tab" data-testid="quotas-models-tab">
      {/* Recent / Flagship Releases Strip */}
      <div className="sf-models-releases-section" data-testid="quotas-recent-releases">
        <div className="sf-models-section-head">
          <span className="sf-models-section-title">
            <Sparkles size={13} aria-hidden="true" />
            <span>近期新发布与旗舰动态</span>
          </span>
          <span className="sf-models-section-meta mono num">
            {catalog.mode === "live" ? "实时上游同步" : "内置基线 · 可点同步上游获取最新"}
          </span>
        </div>

        <div className="sf-models-release-grid">
          {recentHighlights.map((entry) => {
            const normKey = normalizeModelPricingKey(entry.id);
            const isUsed = normalizedUsedSet.has(normKey);
            const isLocal = localAvailableModelIds.has(normKey);
            const brandId = resolveModelBrand(entry.id, { provider: entry.vendor, label: entry.name }) ?? undefined;
            return (
              <div
                key={entry.id}
                className={`sf-model-release-card${isUsed ? " is-used" : ""}`}
                data-testid="quotas-release-card"
                data-model-id={entry.id}
              >
                <div className="sf-model-release-top">
                  <span className="sf-vendor-icon-chip is-sm" data-brand={brandId} aria-hidden="true">
                    <ModelBrandIcon model={entry.id} provider={entry.vendor} label={entry.name} size={15} />
                  </span>
                  <span className="sf-model-release-name truncate" title={`${entry.name} (${entry.id})`}>
                    {entry.name}
                  </span>
                  <span className="sf-model-release-tag mono num">
                    {entry.releaseDate ?? (entry.leaderboard?.rank ? `#${entry.leaderboard.rank}` : "新")}
                  </span>
                </div>

                <div className="sf-model-release-specs mono num">
                  <span>{formatContextWindowShort(entry.contextWindow)} 上下文</span>
                  {entry.maxOutput ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatContextWindowShort(entry.maxOutput)} 输出</span>
                    </>
                  ) : null}
                  {entry.reasoning ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>推理</span>
                    </>
                  ) : null}
                </div>

                <div className="sf-model-release-foot">
                  <span className="sf-model-release-price mono num">
                    入 {formatUsdPricePerM(entry.inputPerM)} / 出 {formatUsdPricePerM(entry.outputPerM)}
                  </span>
                  <span className="sf-model-release-badges">
                    {isUsed ? <span className="mpl-used-badge">近7天在用</span> : null}
                    {isLocal ? <span className="mpl-local-badge">本机可用</span> : null}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Quick Scope + Crisp Vendor Icon Filter Pills */}
      <div className="sf-models-filter-stack">
        <div
          className="sf-models-scope-bar"
          role="tablist"
          aria-label="按模型动态范围筛选"
          data-testid="quotas-models-scope-filter"
        >
          {SCOPE_PILLS.map((pill) => {
            const active = scope === pill.id;
            const count = scopeCounts[pill.id];
            return (
              <button
                key={pill.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`quotas-models-scope-${pill.id}`}
                className={`sf-quotas-host-pill${active ? " is-active" : ""}`}
                onClick={() => setScope(pill.id)}
              >
                <span>{pill.label}</span>
                <span className="sf-quotas-host-count mono num">{count}</span>
              </button>
            );
          })}
        </div>

        <div
          className="sf-models-vendor-pills"
          role="tablist"
          aria-label="按厂商筛选模型"
          data-testid="quotas-models-vendor-pills"
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedVendor === "all"}
            data-testid="quotas-models-vendor-all"
            className={`sf-model-vendor-chip${selectedVendor === "all" ? " is-active" : ""}`}
            onClick={() => setSelectedVendor("all")}
          >
            <span>全部厂商</span>
            <span className="sf-quotas-host-count mono num">{catalog.entries.length}</span>
          </button>
          {visibleVendorChips.map((v) => {
            const active = selectedVendor === v.id;
            const count = vendorCounts.get(v.id) ?? 0;
            const brandId = resolveModelBrand(undefined, { provider: v.brand, label: v.label }) ?? undefined;
            return (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`quotas-models-vendor-${v.id}`}
                className={`sf-model-vendor-chip${active ? " is-active" : ""}`}
                onClick={() => setSelectedVendor(active ? "all" : v.id)}
              >
                <span className="sf-vendor-icon-chip is-xs" data-brand={brandId} aria-hidden="true">
                  <ModelBrandIcon provider={v.brand} label={v.label} size={13} />
                </span>
                <span>{v.label}</span>
                <span className="sf-quotas-host-count mono num">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Full Live Pricing & Leaderboard Table */}
      <ModelPricingLeaderboardView
        catalog={catalog}
        syncing={syncing}
        lastError={lastError}
        activeModelIds={recentUsedModelIds}
        localAvailableModelIds={localAvailableModelIds}
        filterScope={scope}
        vendorOverride={selectedVendor}
        hideVendorSelect
        onSyncUpstream={() => void syncModelPricingFromUpstream()}
      />
    </div>
  );
}
