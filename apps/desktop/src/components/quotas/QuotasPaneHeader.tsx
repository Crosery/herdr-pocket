import type { ReactNode } from "react";
import { ALL_HOSTS_FILTER, ATTENTION_FILTER } from "./quotaPaneHelpers";

export interface QuotasHostFilterPill {
  id: string;
  label: string;
  count: number;
  title: string;
}

export interface QuotasPaneHeaderProps {
  hostPills: readonly QuotasHostFilterPill[];
  effectiveSelectedHost: string;
  onSelectHost: (id: string) => void;
  totalSubscriptionCount: number;
  subscriptionCount: number;
  attentionCount: number;
  onlineHostCount: number;
  barCount: number;
  alertCount: number;
  hasCriticalAlert: boolean;
  syncSummaryText: string;
  isBusy: boolean;
  actionsSlot: ReactNode;
  loginTraySlot?: ReactNode;
  feedbackSlot?: ReactNode;
}

/**
 * Pure leaf Partition 1 header for QuotasPane.
 * Zero store / PocketUI imports to keep the module cycle-free.
 */
export function QuotasPaneHeader({
  hostPills,
  effectiveSelectedHost,
  onSelectHost,
  totalSubscriptionCount,
  subscriptionCount,
  attentionCount,
  onlineHostCount,
  barCount,
  alertCount,
  hasCriticalAlert,
  syncSummaryText,
  isBusy,
  actionsSlot,
  loginTraySlot,
  feedbackSlot,
}: QuotasPaneHeaderProps) {
  return (
    <>
      <div className="sf-quotas-top-bar">
        <div
          className="sf-quotas-host-filter"
          role="tablist"
          aria-label="按状态或设备筛选订阅与额度"
          data-testid="quotas-host-filter"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveSelectedHost === ALL_HOSTS_FILTER}
            className={`sf-quotas-host-pill${effectiveSelectedHost === ALL_HOSTS_FILTER ? " is-active" : ""}`}
            onClick={() => onSelectHost(ALL_HOSTS_FILTER)}
          >
            <span>全部</span>
            <span className="sf-quotas-host-count mono num">{totalSubscriptionCount}</span>
          </button>
          {attentionCount > 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveSelectedHost === ATTENTION_FILTER}
              data-testid="quotas-attention-filter-pill"
              className={`sf-quotas-host-pill is-attention${effectiveSelectedHost === ATTENTION_FILTER ? " is-active" : ""}`}
              onClick={() => onSelectHost(ATTENTION_FILTER)}
            >
              <span className="sf-quotas-attention-dot" aria-hidden="true" />
              <span>需要关注</span>
              <span className="sf-quotas-host-count mono num">{attentionCount}</span>
            </button>
          ) : null}
          {hostPills.map((pill) => {
            const active = effectiveSelectedHost === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`sf-quotas-host-pill${active ? " is-active" : ""}`}
                title={pill.title}
                onClick={() => onSelectHost(pill.id)}
              >
                <span className="truncate">{pill.label}</span>
                <span className="sf-quotas-host-count mono num">{pill.count}</span>
              </button>
            );
          })}
        </div>

        <div className="sf-quotas-toolbar-actions">{actionsSlot}</div>
      </div>

      <div className="sf-quotas-kpi-line mono num" data-testid="quotas-kpi-grid">
        <span className="sf-quotas-kpi-dot-wrap">
          <span
            className={`sf-quotas-sync-dot${isBusy ? " is-syncing" : onlineHostCount > 0 ? " is-online" : ""}`}
            aria-hidden="true"
          />
          <span>{syncSummaryText}</span>
        </span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{onlineHostCount} 台在线</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{subscriptionCount} 账号</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{barCount} 窗口</span>
        {alertCount > 0 ? (
          <>
            <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
            <span className={`sf-quotas-kpi-alert${hasCriticalAlert ? " is-bad" : " is-warn"}`}>
              {alertCount} 项预警
            </span>
          </>
        ) : null}
      </div>

      {loginTraySlot}
      {feedbackSlot}
    </>
  );
}
