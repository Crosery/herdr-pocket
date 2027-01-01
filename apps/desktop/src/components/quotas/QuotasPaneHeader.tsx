import {
  AlertTriangle,
  CheckCircle2,
  LogIn,
  RefreshCw,
  Server,
  UserPlus,
  X,
} from "lucide-react";
import type { ManagedAccountProvider, QuotaAlertItem } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton } from "../PocketUI";
import { QuotasToolbarLoginTray } from "../QuotasPoolSections";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import { formatDisambiguatedHostName } from "../../lib/quotaPresentationHelpers";
import { ALL_HOSTS_FILTER, ATTENTION_FILTER } from "./useQuotasPaneController";

export interface QuotasPaneHeaderProps {
  onlineHosts: readonly HostQuotaTarget[];
  usageHosts: readonly HostQuotaTarget[];
  hostStatsById: ReadonlyMap<string, { quotaCount: number; accountCount: number }>;
  effectiveSelectedHost: string;
  onSelectHost: (id: string) => void;
  totalSubscriptionCount: number;
  subscriptionCount: number;
  attentionCount: number;
  barCount: number;
  alerts: readonly QuotaAlertItem[];
  syncSummaryText: string;
  refreshing: boolean;
  isBusy: boolean;
  accountBusyKey: string | null;
  accountFeedback: { tone: "ok" | "error"; text: string } | null;
  onClearFeedback: () => void;
  toolbarLoginOpen: boolean;
  toolbarLoginProvider: ManagedAccountProvider | null;
  onToggleToolbarLogin: () => void;
  onSelectToolbarLoginProvider: (p: ManagedAccountProvider | null) => void;
  onCloseToolbarLogin: () => void;
  onRefreshAll: () => void;
  onCaptureAll: () => void;
  onOpenMachines: () => void;
}

/**
 * Calm Partition 1 header for QuotasPane:
 * single-row scope filters + concise action controls + whisper-quiet inline KPI summary.
 */
export function QuotasPaneHeader({
  onlineHosts,
  usageHosts,
  hostStatsById,
  effectiveSelectedHost,
  onSelectHost,
  totalSubscriptionCount,
  subscriptionCount,
  attentionCount,
  barCount,
  alerts,
  syncSummaryText,
  refreshing,
  isBusy,
  accountBusyKey,
  accountFeedback,
  onClearFeedback,
  toolbarLoginOpen,
  toolbarLoginProvider,
  onToggleToolbarLogin,
  onSelectToolbarLoginProvider,
  onCloseToolbarLogin,
  onRefreshAll,
  onCaptureAll,
  onOpenMachines,
}: QuotasPaneHeaderProps) {
  const hasCriticalAlert = alerts.some(
    (a) => a.severity === "exhausted" || a.severity === "critical",
  );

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
          {onlineHosts.map((h) => {
            const stat = hostStatsById.get(h.id);
            const pillCount = stat ? stat.accountCount || stat.quotaCount : 0;
            const active = effectiveSelectedHost === h.id;
            const hostDisplayLabel = formatDisambiguatedHostName(h.id, h.name, onlineHosts);
            return (
              <button
                key={h.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`sf-quotas-host-pill${active ? " is-active" : ""}`}
                title={`${hostDisplayLabel} · ${stat?.accountCount ?? 0} 订阅 · ${stat?.quotaCount ?? 0} 窗口`}
                onClick={() => onSelectHost(h.id)}
              >
                <span className="truncate">{hostDisplayLabel}</span>
                <span className="sf-quotas-host-count mono num">{pillCount}</span>
              </button>
            );
          })}
        </div>

        <div className="sf-quotas-toolbar-actions">
          <PocketIconButton
            size="sm"
            tooltip={refreshing ? "刷新中…" : "刷新全部额度"}
            aria-label="刷新"
            data-testid="quotas-refresh-all-btn"
            disabled={onlineHosts.length === 0 || isBusy}
            onClick={onRefreshAll}
          >
            <RefreshCw size={13} className={isBusy ? "spin" : ""} />
          </PocketIconButton>
          {onlineHosts.length === 0 ? (
            <PocketButton size="sm" variant="soft" onClick={onOpenMachines}>
              <Server size={13} />
              <span>设备连接</span>
            </PocketButton>
          ) : (
            <>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="quotas-capture-all-btn"
                disabled={usageHosts.length === 0 || accountBusyKey !== null}
                onClick={onCaptureAll}
              >
                <UserPlus size={12.5} />
                <span>登记当前账号</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="quotas-toolbar-login-btn"
                disabled={usageHosts.length === 0}
                onClick={onToggleToolbarLogin}
              >
                <LogIn size={12.5} />
                <span>新增账号</span>
              </PocketButton>
            </>
          )}
        </div>
      </div>

      <div className="sf-quotas-kpi-line mono num" data-testid="quotas-kpi-grid">
        <span className="sf-quotas-kpi-dot-wrap">
          <span
            className={`sf-quotas-sync-dot${isBusy ? " is-syncing" : onlineHosts.length > 0 ? " is-online" : ""}`}
            aria-hidden="true"
          />
          <span>{syncSummaryText}</span>
        </span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{onlineHosts.length} 台在线</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{subscriptionCount} 账号</span>
        <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
        <span>{barCount} 窗口</span>
        {alerts.length > 0 ? (
          <>
            <span className="sf-quotas-kpi-sep" aria-hidden="true">·</span>
            <span className={`sf-quotas-kpi-alert${hasCriticalAlert ? " is-bad" : " is-warn"}`}>
              {alerts.length} 项预警
            </span>
          </>
        ) : null}
      </div>

      {toolbarLoginOpen && usageHosts[0] ? (
        <QuotasToolbarLoginTray
          host={usageHosts[0]}
          selectedProvider={toolbarLoginProvider}
          onSelectProvider={onSelectToolbarLoginProvider}
          onClose={onCloseToolbarLogin}
        />
      ) : null}

      {accountFeedback ? (
        <div
          className={`sf-quotas-feedback is-${accountFeedback.tone}`}
          data-testid="quotas-account-feedback"
          role="status"
        >
          {accountFeedback.tone === "ok" ? (
            <CheckCircle2 size={14} aria-hidden="true" />
          ) : (
            <AlertTriangle size={14} aria-hidden="true" />
          )}
          <span className="sf-quotas-feedback-text">{accountFeedback.text}</span>
          <PocketIconButton size="sm" aria-label="关闭提示" onClick={onClearFeedback}>
            <X size={13} />
          </PocketIconButton>
        </div>
      ) : null}
    </>
  );
}
