import type { ReactNode } from "react";
import { ALL_HOSTS_FILTER, ATTENTION_FILTER, type QuotasMainTab } from "./quotaPaneHelpers";

export interface QuotasHostFilterPill {
  id: string;
  label: string;
  count: number;
  title: string;
}

const MAIN_TABS: readonly { id: QuotasMainTab; label: string }[] = [
  { id: "overview", label: "用量总览" },
  { id: "accounts", label: "账号与订阅" },
  { id: "models", label: "模型动态" },
];

export interface QuotasPaneHeaderProps {
  activeTab?: QuotasMainTab;
  onSelectTab?: (tab: QuotasMainTab) => void;
  accountsTabCount?: number;
  modelsTabCount?: number;
  showHostFilters?: boolean;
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
  receiptSlot?: ReactNode;
}

/**
 * Pure leaf Partition 1 header for QuotasPane.
 * Renders the 3-tab primary navigation (`用量总览` / `账号与订阅` / `模型动态`),
 * host/attention filters, compact KPI line, and action slots.
 * Zero store / PocketUI imports to keep the module cycle-free.
 */
export function QuotasPaneHeader({
  activeTab = "overview",
  onSelectTab,
  accountsTabCount,
  modelsTabCount,
  showHostFilters = true,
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
  receiptSlot,
}: QuotasPaneHeaderProps) {
  return (
    <>
      {onSelectTab ? (
        <div className="sf-quotas-main-nav">
          <div
            className="sf-quotas-main-tabs"
            role="tablist"
            aria-label="订阅与额度功能分区"
            data-testid="quotas-main-tabs"
          >
            {MAIN_TABS.map((tab) => {
              const active = activeTab === tab.id;
              const badgeCount =
                tab.id === "accounts"
                  ? accountsTabCount
                  : tab.id === "models"
                    ? modelsTabCount
                    : undefined;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`quotas-tab-${tab.id}`}
                  className={`sf-quotas-main-tab${active ? " is-active" : ""}`}
                  onClick={() => onSelectTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  {typeof badgeCount === "number" && badgeCount > 0 ? (
                    <span className="sf-quotas-tab-count mono num">{badgeCount}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="sf-quotas-toolbar-actions">{actionsSlot}</div>
        </div>
      ) : null}

      {showHostFilters ? (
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

          {!onSelectTab ? <div className="sf-quotas-toolbar-actions">{actionsSlot}</div> : null}
        </div>
      ) : null}

      <div className="sf-quotas-kpi-line mono num" data-testid="quotas-kpi-grid">
        <span className="sf-quotas-kpi-dot-wrap">
          <span
            className={`sf-quotas-sync-dot${isBusy ? " is-syncing" : onlineHostCount > 0 ? " is-online" : ""}`}
            aria-hidden="true"
          />
          <span>{syncSummaryText}</span>
        </span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span className="sf-quotas-kpi">{onlineHostCount} 台在线</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span className="sf-quotas-kpi">{subscriptionCount} 账号</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span className="sf-quotas-kpi">{barCount} 窗口</span>
        {alertCount > 0 ? (
          <>
            <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
            <span className={`sf-quotas-kpi sf-quotas-kpi-alert${hasCriticalAlert ? " is-bad" : " is-warn"}`}>
              {alertCount} 项预警
            </span>
          </>
        ) : null}
      </div>

      {loginTraySlot}
      {feedbackSlot}
      {receiptSlot}
    </>
  );
}
