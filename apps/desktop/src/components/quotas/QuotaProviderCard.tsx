import type { ReactNode } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, Monitor } from "lucide-react";
import { resolveModelBrand } from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { QuotaCardMenu, type QuotaCardMenuItem } from "./QuotaCardMenu";
import { MAX_PCT, clampPct, type QuotaBadgeView, type QuotaBarView } from "./quotaPaneHelpers";

export interface QuotaProviderCardProps {
  id: string;
  brandProvider: string;
  title: string;
  source?: string;
  account?: string;
  alertSeverity?: string | null;
  hostSummaryLabel: string;
  hostSummaryTitle: string;
  primaryBadge: QuotaBadgeView | null;
  menuItems: readonly QuotaCardMenuItem[];
  primaryBars: readonly QuotaBarView[];
  secondaryBars: readonly QuotaBarView[];
  hasPool: boolean;
  poolSummary: string;
  poolExpanded: boolean;
  secondaryExpanded: boolean;
  needsAttention: boolean;
  onToggleSecondary: () => void;
  onTogglePool: () => void;
  onOpenAccountsTab?: () => void;
  quickSwitchBar?: ReactNode;
  switcherTray?: ReactNode;
  renderSecondaryToggle?: (ctx: {
    count: number;
    expanded: boolean;
    onToggle: () => void;
  }) => ReactNode;
}

function QuotaBarItem({ bar }: { bar: QuotaBarView }) {
  return (
    <div className="sf-quota-bar-item">
      <div className="sf-quota-bar-top">
        <span className="sf-quota-bar-win truncate">{bar.label}</span>
        <span className="sf-quota-bar-right mono num">
          <span className={`sf-quota-bar-remain tone-${bar.barTone}`}>
            {bar.remainPct <= 0 ? "已用完" : `剩 ${bar.remainText}`}
          </span>
          {bar.resetLabel ? <span className="sf-quota-bar-reset">· {bar.resetLabel}</span> : null}
        </span>
      </div>

      <div className="sf-quota-bar-track" title={bar.tooltip}>
        <div className="sf-quota-bar-fill-clip">
          <span
            className={`sf-quota-bar-fill tone-${bar.barTone}`}
            style={{ width: `${bar.fillWidth}%` }}
          />
        </div>
        {bar.paceElapsedPct !== null ? (
          <span
            className={`sf-quota-pace-tick status-${bar.paceStatus ?? "on_track"}`}
            style={{ left: `${clampPct(MAX_PCT - bar.paceElapsedPct)}%` }}
            aria-hidden="true"
          />
        ) : null}
      </div>

      <div className="sf-quota-bar-foot">
        <span className="sf-quota-bar-used mono num">{bar.usedText}</span>
        {bar.paceLabel ? (
          <span className={`sf-quota-pace-text status-${bar.paceStatus ?? "on_track"} mono`}>
            {bar.paceLabel}
          </span>
        ) : bar.statusMeta ? (
          <span className={`sf-quota-pace-text status-${bar.paceStatus ?? "on_track"} mono`}>
            {bar.statusMeta}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Pure leaf Bento provider card for QuotasPane.
 * Receives pre-formatted view-model props and callbacks; zero store / PocketUI imports.
 */
export function QuotaProviderCard({
  id,
  brandProvider,
  title,
  source,
  account,
  alertSeverity,
  hostSummaryLabel,
  hostSummaryTitle,
  primaryBadge,
  menuItems,
  primaryBars,
  secondaryBars,
  hasPool,
  poolSummary,
  poolExpanded,
  secondaryExpanded,
  needsAttention,
  onToggleSecondary,
  onTogglePool,
  onOpenAccountsTab,
  quickSwitchBar,
  switcherTray,
  renderSecondaryToggle,
}: QuotaProviderCardProps) {
  const brandId = resolveModelBrand(undefined, { provider: brandProvider, label: title }) ?? undefined;
  return (
    <section
      className={`sf-quota-card${alertSeverity ? ` alert-${alertSeverity}` : ""}${needsAttention ? " is-attention" : ""}`}
      data-testid="quotas-provider-card"
      data-provider={id}
    >
      <div className="sf-quota-card-head">
        <div className="sf-quota-card-brand">
          <span className="sf-quota-card-ic sf-vendor-icon-chip" data-brand={brandId} aria-hidden="true">
            <ModelBrandIcon provider={brandProvider} label={title} size={16} />
          </span>
          <div className="sf-quota-card-title-wrap">
            <div className="sf-quota-card-title-row">
              <span className="sf-quota-card-title truncate">{title}</span>
              {source ? <span className="sf-quota-source-pill mono">{source}</span> : null}
            </div>
            {account || hostSummaryLabel ? (
              <div className="sf-quota-meta-row">
                {account ? (
                  <span className="sf-quota-meta-sub mono truncate" title={account}>
                    {account}
                  </span>
                ) : null}
                {hostSummaryLabel ? (
                  <span className="sf-quota-host-summary" title={hostSummaryTitle}>
                    <Monitor size={10} aria-hidden="true" />
                    <span className="truncate">{hostSummaryLabel}</span>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="sf-quota-card-badges" data-testid="quotas-card-header-badges">
          {primaryBadge ? (
            <span
              className={`pk-badge ${primaryBadge.tone} sf-quota-status-pill${primaryBadge.mono ? " mono num" : ""}`}
            >
              {primaryBadge.label}
            </span>
          ) : null}
          <QuotaCardMenu
            label={`${title} 更多操作`}
            testId="quotas-card-more-btn"
            items={menuItems}
          />
        </div>
      </div>

      {quickSwitchBar}

      <div className="sf-quota-bar-list">
        {primaryBars.map((bar) => (
          <QuotaBarItem key={bar.key} bar={bar} />
        ))}
      </div>

      {secondaryBars.length > 0 || hasPool ? (
        <div className="sf-quota-card-foot">
          <div className="sf-quota-disclosure-row">
            {hasPool ? (
              <button
                type="button"
                className={`sf-quota-disclosure-btn${poolExpanded ? " is-open" : ""}`}
                data-testid="quotas-pool-toggle"
                aria-expanded={poolExpanded}
                onClick={onTogglePool}
              >
                <span className="truncate">{poolSummary}</span>
                {poolExpanded ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
              </button>
            ) : null}

            {hasPool && onOpenAccountsTab ? (
              <button
                type="button"
                className="sf-quota-disclosure-link"
                data-testid="quotas-card-open-accounts-btn"
                onClick={onOpenAccountsTab}
              >
                <span>管理</span>
                <ArrowUpRight size={11.5} aria-hidden="true" />
              </button>
            ) : null}

            {secondaryBars.length > 0
              ? renderSecondaryToggle
                ? renderSecondaryToggle({
                    count: secondaryBars.length,
                    expanded: secondaryExpanded,
                    onToggle: onToggleSecondary,
                  })
                : (
                  <button
                    type="button"
                    className={`sf-quota-disclosure-btn${secondaryExpanded ? " is-open" : ""}`}
                    data-testid="quotas-secondary-toggle"
                    aria-expanded={secondaryExpanded}
                    onClick={onToggleSecondary}
                  >
                    <span>次要模型额度（{secondaryBars.length} 项）</span>
                    {secondaryExpanded ? (
                      <ChevronDown size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} aria-hidden="true" />
                    )}
                  </button>
                )
              : null}
          </div>

          {secondaryBars.length > 0 && secondaryExpanded ? (
            <div className="sf-quota-secondary-list" data-testid="quotas-secondary-bars">
              {secondaryBars.map((bar) => (
                <QuotaBarItem key={bar.key} bar={bar} />
              ))}
            </div>
          ) : null}

          {hasPool && poolExpanded ? switcherTray : null}
        </div>
      ) : null}
    </section>
  );
}
