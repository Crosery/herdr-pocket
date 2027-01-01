import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Monitor, UserPlus } from "lucide-react";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { QuotaCardMenu } from "./QuotaCardMenu";
import type { QuotaBadgeView } from "./quotaPaneHelpers";

export interface QuotaOrphanProviderCardProps {
  provider: string;
  brandProvider: string;
  title: string;
  hostId: string;
  hostName: string;
  badge: QuotaBadgeView;
  poolSummary: string;
  poolExpanded: boolean;
  canCapture: boolean;
  captureDisabled: boolean;
  onTogglePool: () => void;
  onCapture: () => void;
  switcherTray: ReactNode;
}

/**
 * Pure leaf card for registered local account pools without active live quota telemetry.
 * Zero store / PocketUI imports to keep the module cycle-free.
 */
export function QuotaOrphanProviderCard({
  provider,
  brandProvider,
  title,
  hostId,
  hostName,
  badge,
  poolSummary,
  poolExpanded,
  canCapture,
  captureDisabled,
  onTogglePool,
  onCapture,
  switcherTray,
}: QuotaOrphanProviderCardProps) {
  return (
    <section
      className="sf-quota-card"
      data-testid="quotas-orphan-provider-card"
      data-provider={provider}
      data-host-id={hostId}
    >
      <div className="sf-quota-card-head">
        <div className="sf-quota-card-brand">
          <span className="sf-quota-card-ic" aria-hidden="true">
            <ModelBrandIcon provider={brandProvider} label={title} size={15} />
          </span>
          <div className="sf-quota-card-title-wrap">
            <div className="sf-quota-card-title-row">
              <span className="sf-quota-card-title truncate">{title}</span>
              <span className="sf-quota-source-pill mono">{provider}</span>
            </div>
            <div className="sf-quota-meta-row">
              <span className="sf-quota-host-summary" title={`来源设备：${hostName}`}>
                <Monitor size={10} aria-hidden="true" />
                <span className="truncate">{hostName}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="sf-quota-card-badges">
          <span className={`pk-badge ${badge.tone} sf-quota-status-pill`}>
            {badge.label}
          </span>
          {canCapture ? (
            <QuotaCardMenu
              label={`${title} 更多操作`}
              items={[
                {
                  key: "capture",
                  label: "登记当前账号",
                  icon: <UserPlus size={12} aria-hidden="true" />,
                  disabled: captureDisabled,
                  onSelect: onCapture,
                },
              ]}
            />
          ) : null}
        </div>
      </div>

      <div className="sf-quota-card-foot">
        <div className="sf-quota-disclosure-row">
          <button
            type="button"
            className={`sf-quota-disclosure-btn${poolExpanded ? " is-open" : ""}`}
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
        </div>
        {poolExpanded ? switcherTray : null}
      </div>
    </section>
  );
}
