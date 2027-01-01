import type { ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  Monitor,
  RotateCcw,
  UserPlus,
} from "lucide-react";
import type {
  HostQuotaGroupBar,
  HostQuotaProviderGroup,
  ManagedAccountProvider,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { PocketBadge } from "../PocketUI";
import { QuotaCardMenu, type QuotaCardMenuItem } from "./QuotaCardMenu";
import type { ProviderHeaderBadge, ProviderPoolHealthSummary } from "../../lib/quotaPoolHelpers";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import {
  resolveBlockingLongerWindowCap,
  resolveLiveBarResetCountdown,
} from "../../lib/quotaPresentationHelpers";
import { fmtPctClean } from "../../lib/turnTelemetry";
import {
  MAX_PCT,
  MIN_VISIBLE_FILL_PCT,
  clampPct,
  formatAccountPoolSummary,
  formatWindowLabel,
  resolveBarHostNames,
  resolveBarTone,
  resolveGroupHostNames,
} from "./quotaPaneHelpers";

export interface CaptureTargetChip {
  host: HostQuotaTarget;
  label: string;
}

export interface HostDisplayChip {
  key: string;
  label: string;
}

export interface QuotaProviderCardProps {
  group: HostQuotaProviderGroup;
  hostChips: readonly HostDisplayChip[];
  headerBadges: readonly ProviderHeaderBadge[];
  managedProvider: ManagedAccountProvider | null;
  captureTargets: readonly CaptureTargetChip[];
  poolHealth: ProviderPoolHealthSummary | null;
  providerAccountCount: number;
  stuckCount: number;
  countdownNowMs: number;
  accountBusyKey: string | null;
  secondaryExpanded: boolean;
  poolExpanded: boolean;
  needsAttention: boolean;
  onToggleSecondary: () => void;
  onTogglePool: () => void;
  onCaptureTarget: (host: HostQuotaTarget, provider: ManagedAccountProvider) => void;
  onRecoverStuck: (() => void) | null;
  quickSwitchBar?: ReactNode;
  switcherTray?: ReactNode;
  renderSecondaryToggle?: (ctx: {
    count: number;
    expanded: boolean;
    onToggle: () => void;
  }) => ReactNode;
}

/**
 * De-nested, restrained Bento provider card for QuotasPane.
 * Uses a clean hairline border and subtle 3px left accent stripe ONLY when attention is required.
 */
export function QuotaProviderCard({
  group: g,
  hostChips,
  headerBadges,
  managedProvider,
  captureTargets,
  poolHealth,
  providerAccountCount,
  stuckCount,
  countdownNowMs,
  accountBusyKey,
  secondaryExpanded,
  poolExpanded,
  needsAttention,
  onToggleSecondary,
  onTogglePool,
  onCaptureTarget,
  onRecoverStuck,
  quickSwitchBar,
  switcherTray,
  renderSecondaryToggle,
}: QuotaProviderCardProps) {
  const hostNames = resolveGroupHostNames(g);
  const secondaryBars = g.secondaryBars ?? [];
  const menuItems: QuotaCardMenuItem[] = [];
  if (managedProvider && captureTargets.length > 0) {
    for (const target of captureTargets) {
      menuItems.push({
        key: `cap-${target.host.id}`,
        label: captureTargets.length > 1 ? `登记到 ${target.label}` : "登记当前账号",
        icon: <UserPlus size={12} aria-hidden="true" />,
        disabled: accountBusyKey !== null,
        testId: "quotas-provider-capture-btn",
        hostId: target.host.id,
        onSelect: () => onCaptureTarget(target.host, managedProvider),
      });
    }
  }
  if (stuckCount > 0 && onRecoverStuck) {
    menuItems.push({
      key: "recover-stuck",
      label: `重拉受阻会话 (${stuckCount})`,
      icon: <RotateCcw size={12} aria-hidden="true" />,
      disabled: accountBusyKey !== null,
      onSelect: onRecoverStuck,
    });
  }
  const poolSummary = formatAccountPoolSummary({
    accountCount: providerAccountCount,
    hostCount: hostChips.length,
    poolHealth,
  });

  // Deduplicate redundant header status badges: keep at most 1 concise badge on card header.
  const primaryBadge = headerBadges[0] ?? null;

  const renderQuotaBarRow = (bar: HostQuotaGroupBar, idx: number, keyPrefix: string) => {
    const blockingCap = resolveBlockingLongerWindowCap(bar, g.bars, countdownNowMs);
    const barTone = blockingCap ? "bad" : resolveBarTone(bar);
    const winLabel = formatWindowLabel(bar.label);
    const resetLabel = resolveLiveBarResetCountdown(bar, countdownNowMs);
    const remainPct = clampPct(bar.remainPct);
    const fillWidth =
      remainPct > 0
        ? Math.max(MIN_VISIBLE_FILL_PCT, Math.min(MAX_PCT, remainPct))
        : 0;
    const barHosts = resolveBarHostNames(bar, hostNames);

    const statusMeta = blockingCap
      ? blockingCap.notice
      : bar.pace
        ? bar.pace.projectedExhaustText
          ? `${bar.pace.label} · ${bar.pace.projectedExhaustText}`
          : bar.pace.label
        : null;

    return (
      <div key={`${keyPrefix}-${bar.label}-${idx}`} className="sf-quota-bar-item">
        <div className="sf-quota-bar-top">
          <span className="sf-quota-bar-win truncate">{winLabel}</span>
          <span className="sf-quota-bar-right mono num">
            <span className={`sf-quota-bar-remain tone-${barTone}`}>
              {bar.remainPct <= 0 ? "已用完" : `剩 ${bar.remainText}`}
            </span>
            {resetLabel ? <span className="sf-quota-bar-reset">· {resetLabel}</span> : null}
          </span>
        </div>

        <div
          className="sf-quota-bar-track"
          title={
            blockingCap
              ? `原始剩余 ${bar.remainText} · ${blockingCap.notice}`
              : bar.pace
                ? `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)} · 时间进度 ${fmtPctClean(bar.pace.elapsedPct)} · ${bar.pace.label}`
                : `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)}`
          }
        >
          <div className="sf-quota-bar-fill-clip">
            <span
              className={`sf-quota-bar-fill tone-${barTone}`}
              style={{ width: `${fillWidth}%` }}
            />
          </div>
          {bar.pace && !blockingCap ? (
            <span
              className={`sf-quota-pace-tick status-${bar.pace.status}`}
              style={{ left: `${clampPct(MAX_PCT - bar.pace.elapsedPct)}%` }}
              aria-hidden="true"
            />
          ) : null}
        </div>

        <div className="sf-quota-bar-foot">
          <span className="sf-quota-bar-used mono num">
            {blockingCap ? blockingCap.notice : `已用 ${fmtPctClean(bar.usedPct)}`}
            {bar.note ? ` · ${bar.note}` : ""}
            {barHosts.length > 0 ? ` · ${barHosts.join("、")}` : ""}
          </span>
          {blockingCap ? (
            <span className="sf-quota-pace-text status-exhausted mono">
              {blockingCap.badgeLabel}
            </span>
          ) : statusMeta ? (
            <span className={`sf-quota-pace-text status-${bar.pace?.status ?? "on_track"} mono`}>
              {statusMeta}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <section
      className={`sf-quota-card${g.alertSeverity ? ` alert-${g.alertSeverity}` : ""}${needsAttention ? " is-attention" : ""}`}
      data-testid="quotas-provider-card"
      data-provider={g.id}
    >
      <div className="sf-quota-card-head">
        <div className="sf-quota-card-brand">
          <span className="sf-quota-card-ic" aria-hidden="true">
            <ModelBrandIcon provider={g.brandProvider} label={g.title} size={15} />
          </span>
          <div className="sf-quota-card-title-wrap">
            <div className="sf-quota-card-title-row">
              <span className="sf-quota-card-title truncate">{g.title}</span>
              {g.source ? <span className="sf-quota-source-pill mono">{g.source}</span> : null}
            </div>
            {g.account || hostChips.length > 0 ? (
              <div className="sf-quota-meta-row">
                {g.account ? (
                  <span className="sf-quota-meta-sub mono truncate" title={g.account}>
                    {g.account}
                  </span>
                ) : null}
                {hostChips.length > 1 ? (
                  <span
                    className="sf-quota-host-summary"
                    title={`来源设备：${hostChips.map((c) => c.label).join("、")}`}
                  >
                    <Monitor size={10} aria-hidden="true" />
                    <span>{hostChips.length} 台设备</span>
                  </span>
                ) : hostChips.length === 1 ? (
                  <span className="sf-quota-host-summary" title={`来源设备：${hostChips[0]!.label}`}>
                    <Monitor size={10} aria-hidden="true" />
                    <span className="truncate">{hostChips[0]!.label}</span>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="sf-quota-card-badges" data-testid="quotas-card-header-badges">
          {primaryBadge ? (
            <PocketBadge
              tone={primaryBadge.tone}
              className={`sf-quota-status-pill${primaryBadge.mono ? " mono num" : ""}`}
            >
              {primaryBadge.label}
            </PocketBadge>
          ) : null}

          <QuotaCardMenu
            label={`${g.title} 更多操作`}
            testId="quotas-card-more-btn"
            items={menuItems}
          />
        </div>
      </div>

      {quickSwitchBar}

      <div className="sf-quota-bar-list">
        {g.bars.map((bar, idx) => renderQuotaBarRow(bar, idx, `${g.id}-primary`))}
      </div>

      {/* Progressive Disclosure Footer: Secondary buckets + Local account pool */}
      {secondaryBars.length > 0 || (managedProvider && providerAccountCount > 0) ? (
        <div className="sf-quota-card-foot">
          <div className="sf-quota-disclosure-row">
            {managedProvider && providerAccountCount > 0 ? (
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
              {secondaryBars.map((bar, idx) =>
                renderQuotaBarRow(bar, idx, `${g.id}-secondary`),
              )}
            </div>
          ) : null}

          {managedProvider && providerAccountCount > 0 && poolExpanded ? switcherTray : null}
        </div>
      ) : null}
    </section>
  );
}
