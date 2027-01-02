/**
 * Tab 1 (`用量总览`) body for QuotasPane.
 * Renders the zero-void Bento live quota cards (attention first, healthy second)
 * and slots for SpendOverviewPanel, compact detected subscriptions, and alert settings.
 */

import type { ReactNode } from "react";
import { Gauge, RefreshCw, Server } from "lucide-react";
import { PocketButton } from "../PocketUI";

export interface QuotasOverviewTabProps {
  hasLiveCards: boolean;
  attentionCount: number;
  healthyCount: number;
  onlineHostCount: number;
  loading: boolean;
  anyLoaded: boolean;
  isBusy: boolean;
  attentionCardsSlot: ReactNode;
  healthyCardsSlot: ReactNode;
  onOpenMachines: () => void;
  onRefreshAll: () => void;
  afterLiveSlot: ReactNode;
}

export function QuotasOverviewTab({
  hasLiveCards,
  attentionCount,
  healthyCount,
  onlineHostCount,
  loading,
  anyLoaded,
  isBusy,
  attentionCardsSlot,
  healthyCardsSlot,
  onOpenMachines,
  onRefreshAll,
  afterLiveSlot,
}: QuotasOverviewTabProps) {
  return (
    <div className="sf-quotas-tab-panel" data-testid="quotas-overview-tab">
      {hasLiveCards ? (
        <div className="sf-quotas-sections" data-testid="quotas-live-groups">
          {attentionCount > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-attention">
              <div className="sf-quotas-section-head">
                <span className="sf-quotas-section-dot is-attention" aria-hidden="true" />
                <span>需要关注</span>
                <span className="sf-quotas-section-count mono num">{attentionCount}</span>
              </div>
              <div className="sf-quotas-bento-grid">{attentionCardsSlot}</div>
            </div>
          ) : null}

          {healthyCount > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-healthy">
              <div className="sf-quotas-section-head">
                <span className="sf-quotas-section-dot is-healthy" aria-hidden="true" />
                <span>运行正常</span>
                <span className="sf-quotas-section-count mono num">{healthyCount}</span>
              </div>
              <div className="sf-quotas-bento-grid">{healthyCardsSlot}</div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-empty" data-testid="quotas-empty-state">
          {onlineHostCount === 0 ? (
            <>
              <Server size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无在线设备</div>
              <PocketButton size="sm" variant="soft" onClick={onOpenMachines}>
                <Server size={13} />
                <span>设备连接</span>
              </PocketButton>
            </>
          ) : loading && !anyLoaded ? (
            <>
              <RefreshCw size={18} className="sf-quotas-empty-ic spin" aria-hidden="true" />
              <div className="sf-quotas-empty-title">同步中…</div>
            </>
          ) : (
            <>
              <Gauge size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无 OAuth 实时额度</div>
              <PocketButton size="sm" variant="soft" disabled={isBusy} onClick={onRefreshAll}>
                <RefreshCw size={13} className={isBusy ? "spin" : ""} />
                <span>刷新</span>
              </PocketButton>
            </>
          )}
        </div>
      )}

      {afterLiveSlot}
    </div>
  );
}
