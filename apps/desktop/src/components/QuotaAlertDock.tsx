import { memo, useCallback, useMemo, type CSSProperties } from "react";
import { AlertTriangle, ArrowUpRight, ShieldAlert, X } from "lucide-react";
import type { QuotaAlertItem } from "@herdr-pocket/protocol";
import { PocketButton } from "./PocketUI";
import {
  acknowledgeVisibleQuotaAlerts,
  quotaAlertCenterStore,
} from "../lib/hostQuotasStore";
import { fmtPctClean } from "../lib/turnTelemetry";
import { openSettingsFrame, shellStore } from "../shell/shellStore";

/** Maximum individual quota rows displayed inside the single coalesced notification card. */
const MAX_COALESCED_ALERT_ROWS = 2;
/** Edge margin (px) keeping the floating notification card clear of window chrome and panels. */
const DOCK_EDGE_OFFSET_PX = 18;

export interface CoalescedQuotaAlertSummary {
  severity: "warn" | "critical" | "exhausted";
  title: string;
  subtitle: string;
  previewItems: QuotaAlertItem[];
  overflowCount: number;
}

function formatItemLabel(alert: QuotaAlertItem): string {
  const win = alert.windowLabel.trim();
  if (!win) return alert.providerTitle;
  if (win.toLowerCase().includes(alert.providerTitle.toLowerCase())) return win;
  return `${alert.providerTitle} · ${win}`;
}

function formatItemMetric(alert: QuotaAlertItem): string {
  if (alert.severity === "exhausted" || alert.remainPct <= 0) return "已耗尽";
  return `剩 ${fmtPctClean(alert.remainPct)}`;
}

/**
 * Pure presentation summarizer that coalesces 1..N unacknowledged quota alerts into a single
 * concise headline, breakdown subtitle, and bounded preview rows (max 2 rows + `+N` overflow).
 */
export function buildCoalescedQuotaAlertSummary(
  alerts: readonly QuotaAlertItem[],
): CoalescedQuotaAlertSummary | null {
  if (!alerts.length) return null;
  let exhaustedCount = 0;
  let criticalCount = 0;
  let warnCount = 0;
  for (let i = 0; i < alerts.length; i += 1) {
    const sev = alerts[i]!.severity;
    if (sev === "exhausted") exhaustedCount += 1;
    else if (sev === "critical") criticalCount += 1;
    else warnCount += 1;
  }

  const severity: "warn" | "critical" | "exhausted" =
    exhaustedCount > 0 ? "exhausted" : criticalCount > 0 ? "critical" : "warn";

  if (alerts.length === 1) {
    const only = alerts[0]!;
    const label = formatItemLabel(only);
    const title =
      only.severity === "exhausted"
        ? `${label} 已耗尽`
        : `${label} 仅剩 ${fmtPctClean(only.remainPct)}`;
    const subtitleParts: string[] = [];
    if (only.resetText) {
      subtitleParts.push(only.resetText === "即将重置" ? "即将重置" : `${only.resetText} 后重置`);
    }
    if (only.hostNames && only.hostNames.length > 0) {
      subtitleParts.push(only.hostNames.join("、"));
    }
    return {
      severity,
      title,
      subtitle: subtitleParts.join(" · ") || "当前周期内仅提醒一次",
      previewItems: [only],
      overflowCount: 0,
    };
  }

  const breakdown: string[] = [];
  if (exhaustedCount > 0) breakdown.push(`${exhaustedCount} 项已耗尽`);
  if (criticalCount > 0) breakdown.push(`${criticalCount} 项告急`);
  if (warnCount > 0) breakdown.push(`${warnCount} 项低额度`);

  return {
    severity,
    title: `${alerts.length} 项订阅额度预警`,
    subtitle: breakdown.join(" · "),
    previewItems: alerts.slice(0, MAX_COALESCED_ALERT_ROWS),
    overflowCount: Math.max(0, alerts.length - MAX_COALESCED_ALERT_ROWS),
  };
}

export interface QuotaAlertDockProps {
  variant?: "desktop" | "mobile";
  onOpenQuotas?: () => void;
}

/**
 * Sleek, frosted-glass, single coalesced notification surface for unacknowledged quota alerts.
 * - Never stacks multiple popups: 2+ concurrent alerts merge into one compact summary card.
 * - Dismissing (`知道了`) or opening details (`查看额度`) acknowledges every displayed window
 *   deterministically across reloads and connected devices.
 * - Positioned strictly clear of topbars, left sidebar (`任务`), right panels, and composer.
 */
export const QuotaAlertDock = memo(function QuotaAlertDock({
  variant = "desktop",
  onOpenQuotas,
}: QuotaAlertDockProps) {
  const alerts = quotaAlertCenterStore.use((s) => s.alerts);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const settingsOpen = shellStore.use((s) => s.settings);
  const panel = shellStore.use((s) => s.panel);
  const panelWidth = shellStore.use((s) => s.panelWidth);

  const summary = useMemo(() => buildCoalescedQuotaAlertSummary(alerts), [alerts]);

  const handleDismiss = useCallback(() => {
    acknowledgeVisibleQuotaAlerts({ flush: true });
  }, []);

  const handleOpenQuotas = useCallback(() => {
    acknowledgeVisibleQuotaAlerts({ flush: true });
    if (onOpenQuotas) {
      onOpenQuotas();
    } else {
      openSettingsFrame("quotas");
    }
  }, [onOpenQuotas]);

  if (!summary) return null;
  if (variant === "desktop" && settingsOpen === "quotas") return null;

  const isCriticalTone = summary.severity === "exhausted" || summary.severity === "critical";
  const dockStyle: CSSProperties | undefined =
    variant === "desktop" && workbenchMode === "work" && panel
      ? { right: `${Math.round(panelWidth) + DOCK_EDGE_OFFSET_PX}px` }
      : undefined;

  const dockModeClass =
    variant === "mobile"
      ? "is-mobile"
      : workbenchMode === "assistant"
        ? "is-assistant"
        : "is-work";

  return (
    <div
      className={`pk-quota-alert-dock ${dockModeClass}`}
      style={dockStyle}
      data-testid="quota-alert-dock"
      role="status"
      aria-live="polite"
    >
      <div
        className={`pk-quota-alert-card sev-${summary.severity}`}
        data-testid="quota-alert-card"
        data-severity={summary.severity}
        data-count={alerts.length}
      >
        <span className="pk-quota-alert-accent" aria-hidden="true" />
        <div className="pk-quota-alert-head">
          <span className={`pk-quota-alert-icon sev-${summary.severity}`} aria-hidden="true">
            {isCriticalTone ? <ShieldAlert size={15} /> : <AlertTriangle size={15} />}
          </span>
          <div className="pk-quota-alert-titles">
            <div className="pk-quota-alert-title truncate">{summary.title}</div>
            <div className="pk-quota-alert-sub truncate">{summary.subtitle}</div>
          </div>
          <button
            type="button"
            className="pk-quota-alert-close"
            aria-label="关闭额度提醒"
            data-testid="quota-alert-close-btn"
            onClick={handleDismiss}
          >
            <X size={14} />
          </button>
        </div>

        {alerts.length > 1 ? (
          <div className="pk-quota-alert-rows" data-testid="quota-alert-preview-rows">
            {summary.previewItems.map((item) => (
              <div key={item.alertKey} className="pk-quota-alert-row">
                <span className={`pk-quota-alert-dot sev-${item.severity}`} aria-hidden="true" />
                <span className="pk-quota-alert-row-label truncate">{formatItemLabel(item)}</span>
                <span className={`pk-quota-alert-row-val mono num sev-${item.severity}`}>
                  {formatItemMetric(item)}
                </span>
                {item.resetText && item.resetText !== "即将重置" ? (
                  <span className="pk-quota-alert-row-reset mono num">{item.resetText}</span>
                ) : null}
              </div>
            ))}
            {summary.overflowCount > 0 ? (
              <div className="pk-quota-alert-overflow">
                <span>另有 {summary.overflowCount} 项低额度窗口</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="pk-quota-alert-actions">
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="quota-alert-dismiss-btn"
            onClick={handleDismiss}
          >
            知道了
          </PocketButton>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="quota-alert-open-btn"
            onClick={handleOpenQuotas}
          >
            <span>查看额度</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </PocketButton>
        </div>
      </div>
    </div>
  );
});
