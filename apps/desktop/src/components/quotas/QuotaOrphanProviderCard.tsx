import { ChevronDown, ChevronRight, Monitor, UserPlus } from "lucide-react";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { PocketBadge } from "../PocketUI";
import { resolveOrphanGroupStatusBadge } from "../../lib/quotaPresentationHelpers";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import { QuotaCardMenu } from "./QuotaCardMenu";
import { formatAccountPoolSummary } from "./quotaPaneHelpers";

export interface OrphanProviderGroupView {
  key: string;
  provider: ManagedAccountProvider;
  brandProvider: string;
  title: string;
  hostId: string;
  hostName: string;
  accounts: RegisteredAccountView[];
}

export interface QuotaOrphanProviderCardProps {
  group: OrphanProviderGroupView;
  targetHost: HostQuotaTarget | undefined;
  accountBusyKey: string | null;
  poolExpanded: boolean;
  onTogglePool: () => void;
  onCaptureTarget: (host: HostQuotaTarget, provider: ManagedAccountProvider) => void;
  switcherTray: React.ReactNode;
}

/**
 * Calm de-nested card for registered local account pools without active live quota telemetry.
 */
export function QuotaOrphanProviderCard({
  group: og,
  targetHost,
  accountBusyKey,
  poolExpanded,
  onTogglePool,
  onCaptureTarget,
  switcherTray,
}: QuotaOrphanProviderCardProps) {
  const orphanBadge = resolveOrphanGroupStatusBadge(og.accounts);
  const poolSummary = formatAccountPoolSummary({
    accountCount: og.accounts.length,
    hostCount: 1,
    poolHealth: null,
  });

  return (
    <section
      className="sf-quota-card"
      data-testid="quotas-orphan-provider-card"
      data-provider={og.provider}
      data-host-id={og.hostId}
    >
      <div className="sf-quota-card-head">
        <div className="sf-quota-card-brand">
          <span className="sf-quota-card-ic" aria-hidden="true">
            <ModelBrandIcon provider={og.brandProvider} label={og.title} size={15} />
          </span>
          <div className="sf-quota-card-title-wrap">
            <div className="sf-quota-card-title-row">
              <span className="sf-quota-card-title truncate">{og.title}</span>
              <span className="sf-quota-source-pill mono">{og.provider}</span>
            </div>
            <div className="sf-quota-meta-row">
              <span className="sf-quota-host-summary" title={`来源设备：${og.hostName}`}>
                <Monitor size={10} aria-hidden="true" />
                <span className="truncate">{og.hostName}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="sf-quota-card-badges">
          <PocketBadge tone={orphanBadge.tone} className="sf-quota-status-pill">
            {orphanBadge.label}
          </PocketBadge>
          {targetHost ? (
            <QuotaCardMenu
              label={`${og.title} 更多操作`}
              items={[
                {
                  key: "capture",
                  label: "登记当前账号",
                  icon: <UserPlus size={12} aria-hidden="true" />,
                  disabled: accountBusyKey !== null,
                  onSelect: () => onCaptureTarget(targetHost, og.provider),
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
