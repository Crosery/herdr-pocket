import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeftRight, ChevronUp, ShieldAlert, X } from "lucide-react";
import type { ManagedAccountProvider, QuotaAlertItem, RegisteredAccountView } from "@herdr-pocket/protocol";
import { modalStackStore, topBannerVisibilityStore, useToast } from "./PocketUI";
import { QuotaAlertSwitchPopover } from "./QuotaAlertSwitchPopover";
import "../styles/quota-alert-floating.css";
import {
  acknowledgeVisibleQuotaAlerts,
  quotaAlertCenterStore,
  type HostQuotaTarget,
} from "../lib/hostQuotasStore";
import {
  fetchMultiHostAccounts,
  resolveManagedProviderForGroup,
  useMultiHostAccounts,
} from "../lib/accountRegistryStore";
import {
  findQuotaStuckAgentsForProvider,
  formatShortAccountAlias,
  formatSwitchAndRecoverFeedback,
  pickBestBackupAccount,
  switchAndRecoverAccount,
} from "../lib/accountRecoveryClient";
import { allAgents, liveStore } from "../lib/store";
import { fmtPctClean } from "../lib/turnTelemetry";
import { teaHouseStore } from "../lib/teaHouse";
import { openSettingsFrame, shellStore, tabLeaves, type ShellTab } from "../shell/shellStore";

/** Maximum individual quota alerts previewed inline in a multi-alert pill summary. */
const MAX_COALESCED_ALERT_ROWS = 2;
/**
 * Standard non-blocking top-center notification display duration (ms):
 * gives the user enough time to read a concise quota alert without forcing a mandatory click,
 * then passively acknowledges the displayed batch across reloads and connected devices.
 */
export const QUOTA_BANNER_AUTO_DISMISS_MS = 4_500;

export interface CoalescedQuotaAlertSummary {
  severity: "warn" | "critical" | "exhausted";
  /** Single concise text line rendered inside the top-center frosted capsule. */
  line: string;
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

function formatCompactProviderMetric(alert: QuotaAlertItem): string {
  const name = alert.providerTitle.replace(/\s*\([^)]*\)\s*/g, "").trim() || alert.providerTitle;
  if (alert.severity === "exhausted" || alert.remainPct <= 0) return `${name} 已耗尽`;
  return `${name} 剩 ${fmtPctClean(alert.remainPct)}`;
}

/**
 * Pure presentation summarizer that coalesces 1..N unacknowledged quota alerts into a single
 * ultra-compact top-center capsule line (never stacking multiple banners or forcing clicks).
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
      only.severity === "exhausted" || only.remainPct <= 0
        ? `${label} 已耗尽`
        : `${label} 仅剩 ${fmtPctClean(only.remainPct)}`;
    const resetText = only.resetText
      ? only.resetText === "即将重置"
        ? "即将重置"
        : `${only.resetText} 后重置`
      : "";
    const line = resetText ? `${title} · ${resetText}` : title;
    return {
      severity,
      line,
      title,
      subtitle: resetText,
      previewItems: [only],
      overflowCount: 0,
    };
  }

  const previewItems = alerts.slice(0, MAX_COALESCED_ALERT_ROWS);
  const overflowCount = Math.max(0, alerts.length - MAX_COALESCED_ALERT_ROWS);
  const previewText = previewItems.map(formatCompactProviderMetric).join("、");
  const title = `${alerts.length} 项额度预警`;
  const line = `${title}：${previewText}${overflowCount > 0 ? " 等" : ""}`;

  const breakdown: string[] = [];
  if (exhaustedCount > 0) breakdown.push(`${exhaustedCount} 项已耗尽`);
  if (criticalCount > 0) breakdown.push(`${criticalCount} 项告急`);
  if (warnCount > 0) breakdown.push(`${warnCount} 项低额度`);

  return {
    severity,
    line,
    title,
    subtitle: breakdown.join(" · "),
    previewItems,
    overflowCount,
  };
}

export interface QuotaAlertDockProps {
  variant?: "desktop" | "mobile";
  /**
   * Layout placement for desktop:
   * - `"overlay"` (default): fixed stage banner used on Assistant stage & standalone tests.
   * - `"work-flow"`: legacy in-flow bar retained for explicit caller opt-in.
   * - `"floating-corner"`: zero-top-shift bottom-right floating card with aligned quick-switch popover.
   */
  placement?: "overlay" | "work-flow" | "floating-corner";
  onOpenQuotas?: () => void;
}

/**
 * Pure guard deciding whether the passive `QUOTA_BANNER_AUTO_DISMISS_MS` auto-dismiss &
 * auto-acknowledge countdown may run:
 * - NEVER auto-dismisses severe `"exhausted"` quota alerts (they require explicit user action).
 * - NEVER starts the countdown while the window is hidden (`visibilityState !== "visible"`)
 *   or unfocused (`!document.hasFocus()`), preventing missed alerts from silently self-acking.
 */
export function shouldAutoDismissQuotaBanner(opts: {
  visible: boolean;
  alertBatchKey: string;
  paused: boolean;
  severity: CoalescedQuotaAlertSummary["severity"] | undefined;
  documentVisible: boolean;
  windowFocused: boolean;
}): boolean {
  if (!opts.visible || !opts.alertBatchKey || opts.paused) return false;
  if (opts.severity === "exhausted") return false;
  if (!opts.documentVisible || !opts.windowFocused) return false;
  return true;
}

function readDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible";
}

function readWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

/**
 * Refined, top-center auto-dismissing frosted capsule for unacknowledged quota alerts.
 * - Strictly positioned at TOP-CENTER (zero bottom-right sticky card).
 * - Coalesces 1..N alerts into ONE compact single-row pill (`height <= 42px`).
 * - Passively auto-dismisses & auto-acknowledges non-exhausted alerts after
 *   `QUOTA_BANNER_AUTO_DISMISS_MS` ONLY while the window is visible, focused, and not hovered.
 *   Severe `"exhausted"` alerts stay visible until explicitly inspected or dismissed.
 */
/**
 * Pure guard deciding whether the active work tab is a real split-pane workspace
 * (strictly excluding single-pane tabs and task-board tabs so the quota capsule
 * never drops onto the calendar toolbar).
 */
export function isSplitWorkPaneActive(s: {
  workbenchMode?: string;
  tabs?: readonly ShellTab[];
  selectedSpace?: string | null;
  activeBySpace?: Record<string, string | null>;
  active?: string | null;
}): boolean {
  if (s.workbenchMode !== "work" || !Array.isArray(s.tabs)) return false;
  const activeId = s.selectedSpace ? (s.activeBySpace?.[s.selectedSpace] ?? s.active) : s.active;
  const activeTab = (activeId ? s.tabs.find((t) => t.id === activeId) : null) ?? s.tabs[0] ?? null;
  if (!activeTab || activeTab.kind === "tasks") return false;
  const leaves = tabLeaves(activeTab);
  if (leaves.length <= 1) return false;
  if (leaves.every((leaf) => leaf.content.kind === "tasks")) return false;
  return true;
}

export const QuotaAlertDock = memo(function QuotaAlertDock({
  variant = "desktop",
  placement = "overlay",
  onOpenQuotas,
}: QuotaAlertDockProps) {
  const toast = useToast();
  const alerts = quotaAlertCenterStore.use((s) => s.alerts);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const isSplitWorkPane = shellStore.use(isSplitWorkPaneActive);
  const panelOpen = shellStore.use((s) => s.panel !== null);
  const hasActiveChatComposer = shellStore.use((s) => {
    if (s.workbenchMode !== "work" || s.panel !== null || !Array.isArray(s.tabs)) return false;
    const activeId = s.selectedSpace ? (s.activeBySpace?.[s.selectedSpace] ?? s.active) : s.active;
    const activeTab = (activeId ? s.tabs.find((t) => t.id === activeId) : null) ?? s.tabs[0] ?? null;
    if (!activeTab || activeTab.kind === "tasks") return false;
    return tabLeaves(activeTab).some(
      (leaf) => leaf.content.kind === "agent" && leaf.content.mode === "chat",
    );
  });
  const settingsOpen = shellStore.use((s) => s.settings);
  const hasOpenModal = modalStackStore.use((s) => s.stack.length > 0);
  const teaSurfaceActive = teaHouseStore.use((s) => s.teaSurfaceActive);
  const devices = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const [paused, setPaused] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [documentVisible, setDocumentVisible] = useState(readDocumentVisible);
  const [windowFocused, setWindowFocused] = useState(readWindowFocused);

  const summary = useMemo(() => buildCoalescedQuotaAlertSummary(alerts), [alerts]);
  const onlineHosts = useMemo<HostQuotaTarget[]>(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host" && d.online)
        .map((d) => ({ id: d.id, name: d.name || d.id })),
    [devices],
  );
  const { accounts: registeredAccounts, anyLoaded: accountsLoaded } = useMultiHostAccounts(onlineHosts);

  const exhaustedRecoveryPlan = useMemo<{
    provider: ManagedAccountProvider;
    host: HostQuotaTarget;
    backup: RegisteredAccountView;
    stuckCount: number;
    label: string;
    shortAlias: string;
    pctText: string;
  } | null>(() => {
    if (summary?.severity !== "exhausted") return null;
    const flatAgents = allAgents(agentsMap);
    for (const alert of alerts) {
      if (alert.severity !== "exhausted") continue;
      const provider = resolveManagedProviderForGroup(alert.providerKey, alert.source);
      if (!provider) continue;
      const candidateHost =
        (alert.hostId ? onlineHosts.find((h) => h.id === alert.hostId) : undefined) ??
        (alert.hostId ? { id: alert.hostId, name: alert.hostName || alert.hostId } : onlineHosts[0]);
      if (!candidateHost) continue;
      const { best } = pickBestBackupAccount(registeredAccounts, { provider, hostId: candidateHost.id });
      if (!best) continue;
      const stuckCount = findQuotaStuckAgentsForProvider(flatAgents, provider, candidateHost.id).length;
      const alias = formatShortAccountAlias(best);
      const pctText = typeof best.primaryRemainPct === "number" ? ` ${Math.round(best.primaryRemainPct)}%` : "";
      const recoverPart = stuckCount > 0 ? ` 并续跑 ${stuckCount} 个` : "";
      return {
        provider,
        host: candidateHost,
        backup: best,
        stuckCount,
        shortAlias: alias,
        pctText: pctText.trim(),
        label: `一键换号续跑（切至 ${alias}${pctText}${recoverPart}）`,
      };
    }
    return null;
  }, [agentsMap, alerts, onlineHosts, registeredAccounts, summary?.severity]);

  useEffect(() => {
    if (
      (summary?.severity !== "exhausted" && !switcherOpen) ||
      onlineHosts.length === 0 ||
      accountsLoaded
    ) {
      return;
    }
    void fetchMultiHostAccounts(onlineHosts, { sweepStandby: false });
  }, [accountsLoaded, onlineHosts, summary?.severity, switcherOpen]);
  const isFloatingCorner = variant === "desktop" && placement === "floating-corner";
  const placementActive =
    placement === "work-flow" || placement === "floating-corner"
      ? variant === "desktop" && workbenchMode === "work"
      : true;
  const visible =
    placementActive &&
    Boolean(summary) &&
    !(
      variant === "desktop" &&
      (settingsOpen === "quotas" || hasOpenModal || (workbenchMode === "assistant" && teaSurfaceActive))
    );
  useEffect(() => {
    if (!visible && switcherOpen) setSwitcherOpen(false);
  }, [switcherOpen, visible]);
  const alertBatchKey = useMemo(
    () => (visible ? alerts.map((a) => a.alertKey).join("\u0001") : ""),
    [alerts, visible],
  );

  // Track window visibility and focus so hidden/unfocused windows never auto-ack unseen alerts.
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const syncState = () => {
      setDocumentVisible(readDocumentVisible());
      setWindowFocused(readWindowFocused());
    };
    const onFocus = () => {
      setDocumentVisible(readDocumentVisible());
      setWindowFocused(true);
    };
    const onBlur = () => {
      setWindowFocused(false);
    };
    syncState();
    document.addEventListener("visibilitychange", syncState);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", syncState);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Coordinate with `.toast-viewport` only when rendered as a top-center banner.
  useEffect(() => {
    const occupiesTopBanner = visible && !isFloatingCorner;
    const isAssistant = variant === "desktop" && workbenchMode === "assistant";
    topBannerVisibilityStore.set((prev) =>
      prev.active === occupiesTopBanner && prev.assistantMode === isAssistant
        ? prev
        : { active: occupiesTopBanner, assistantMode: isAssistant },
    );
    return () => {
      topBannerVisibilityStore.set((prev) =>
        prev.active ? { active: false, assistantMode: false } : prev,
      );
    };
  }, [isFloatingCorner, variant, visible, workbenchMode]);

  const allowAutoDismiss = shouldAutoDismissQuotaBanner({
    visible,
    alertBatchKey,
    paused: paused || switcherOpen,
    severity: summary?.severity,
    documentVisible,
    windowFocused,
  });

  // Passive seen-once auto-dismiss + auto-ack after QUOTA_BANNER_AUTO_DISMISS_MS (only when
  // visible, focused, unhovered, and non-exhausted).
  useEffect(() => {
    if (!allowAutoDismiss) return;
    const timer = setTimeout(() => {
      acknowledgeVisibleQuotaAlerts({ flush: true });
    }, QUOTA_BANNER_AUTO_DISMISS_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [alertBatchKey, allowAutoDismiss]);

  const handleDismiss = useCallback(() => {
    setPaused(false);
    setSwitcherOpen(false);
    acknowledgeVisibleQuotaAlerts({ flush: true });
  }, []);

  const handleOpenSettings = useCallback(() => {
    setPaused(false);
    setSwitcherOpen(false);
    acknowledgeVisibleQuotaAlerts({ flush: true });
    if (onOpenQuotas) {
      onOpenQuotas();
    } else {
      openSettingsFrame("quotas");
    }
  }, [onOpenQuotas]);

  const handleOpenQuotas = useCallback(() => {
    if (isFloatingCorner && !onOpenQuotas) {
      setSwitcherOpen((prev) => !prev);
      return;
    }
    handleOpenSettings();
  }, [handleOpenSettings, isFloatingCorner, onOpenQuotas]);

  const handleQuickSwitchAndRecover = useCallback(async () => {
    if (!exhaustedRecoveryPlan || switching) return;
    setSwitching(true);
    try {
      const res = await switchAndRecoverAccount(exhaustedRecoveryPlan.host, {
        provider: exhaustedRecoveryPlan.provider,
        accountId: exhaustedRecoveryPlan.backup.id,
        recoverStuck: true,
        scope: "quota_stuck_only",
        autoContinue: true,
        trigger: "manual",
      });
      const fb = formatSwitchAndRecoverFeedback(res);
      toast(fb.text, fb.tone === "error");
      if (res.ok) {
        setPaused(false);
        acknowledgeVisibleQuotaAlerts({ flush: true });
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "一键换号续跑失败", true);
    } finally {
      setSwitching(false);
    }
  }, [exhaustedRecoveryPlan, switching, toast]);

  if (!visible || !summary) return null;

  const isCriticalTone = summary.severity === "exhausted" || summary.severity === "critical";
  const isWorkFlow = variant === "desktop" && placement === "work-flow";
  const dockModeClass =
    variant === "mobile"
      ? "is-mobile"
      : isFloatingCorner
        ? `is-work is-floating-corner${isSplitWorkPane ? " is-split" : ""}${hasActiveChatComposer && !panelOpen ? " has-composer-clearance" : ""}`
        : workbenchMode === "assistant"
          ? "is-assistant"
          : isSplitWorkPane
            ? isWorkFlow
              ? "is-work is-split is-flow"
              : "is-work is-split"
            : isWorkFlow
              ? "is-work is-flow"
              : "is-work";

  if (isFloatingCorner) {
    const quickSwitchLabel = exhaustedRecoveryPlan
      ? switching
        ? "换号续跑中…"
        : `一键换号 · ${exhaustedRecoveryPlan.shortAlias}${exhaustedRecoveryPlan.pctText ? ` ${exhaustedRecoveryPlan.pctText}` : ""}`
      : "";
    return (
      <div
        className={`pk-quota-alert-dock ${dockModeClass}`}
        data-testid="quota-alert-dock"
        data-placement={placement}
        role="status"
        aria-live="polite"
      >
        <QuotaAlertSwitchPopover
          open={switcherOpen}
          alerts={alerts}
          onlineHosts={onlineHosts}
          registeredAccounts={registeredAccounts}
          onClose={() => setSwitcherOpen(false)}
          onOpenSettings={handleOpenSettings}
          onSwitchedSuccess={handleDismiss}
        />
        <div
          className={`pk-quota-alert-card is-floating-card sev-${summary.severity}`}
          data-testid="quota-alert-card"
          data-severity={summary.severity}
          data-count={alerts.length}
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={() => setPaused(false)}
        >
          <div className="pk-quota-float-head">
            <span className={`pk-quota-alert-icon sev-${summary.severity}`} aria-hidden="true">
              {isCriticalTone ? <ShieldAlert size={14} /> : <AlertTriangle size={14} />}
            </span>
            <div className="pk-quota-float-copy">
              <div className="pk-quota-float-title truncate" title={summary.line}>
                {summary.title}
              </div>
              {summary.subtitle ? (
                <div className="pk-quota-float-sub mono truncate" title={summary.subtitle}>
                  {summary.subtitle}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="pk-quota-alert-close"
              aria-label="关闭额度提醒"
              data-testid="quota-alert-close-btn"
              onClick={handleDismiss}
            >
              <X size={13} />
            </button>
          </div>
          <div className={`pk-quota-float-actions${exhaustedRecoveryPlan ? "" : " is-single"}`}>
            {exhaustedRecoveryPlan ? (
              <button
                type="button"
                className="pk-quota-alert-primary"
                data-testid="quota-alert-quick-switch-btn"
                disabled={switching}
                title={exhaustedRecoveryPlan.label}
                onClick={() => void handleQuickSwitchAndRecover()}
              >
                <ArrowLeftRight size={12} aria-hidden="true" />
                <span className="truncate">{quickSwitchLabel}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="pk-quota-alert-view"
              data-testid="quota-alert-open-btn"
              aria-expanded={switcherOpen}
              onClick={handleOpenQuotas}
            >
              <span>查看</span>
              <ChevronUp
                size={12}
                aria-hidden="true"
                style={{
                  transform: switcherOpen ? "rotate(180deg)" : undefined,
                  transition: "transform 140ms ease",
                }}
              />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`pk-quota-alert-dock ${dockModeClass}`}
      data-testid="quota-alert-dock"
      data-placement={placement}
      role="status"
      aria-live="polite"
    >
      <div
        className={`pk-quota-alert-card sev-${summary.severity}`}
        data-testid="quota-alert-card"
        data-severity={summary.severity}
        data-count={alerts.length}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={() => setPaused(false)}
      >
        <span className={`pk-quota-alert-icon sev-${summary.severity}`} aria-hidden="true">
          {isCriticalTone ? <ShieldAlert size={14} /> : <AlertTriangle size={14} />}
        </span>
        <span className="pk-quota-alert-text truncate" title={summary.line}>
          {summary.line}
        </span>
        {exhaustedRecoveryPlan ? (
          <button
            type="button"
            className="pk-quota-alert-primary"
            data-testid="quota-alert-quick-switch-btn"
            disabled={switching}
            title={exhaustedRecoveryPlan.label}
            onClick={() => void handleQuickSwitchAndRecover()}
          >
            <ArrowLeftRight size={11.5} aria-hidden="true" />
            <span className="truncate">{switching ? "换号续跑中…" : exhaustedRecoveryPlan.label}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="pk-quota-alert-view"
          data-testid="quota-alert-open-btn"
          onClick={handleOpenQuotas}
        >
          查看
        </button>
        <button
          type="button"
          className="pk-quota-alert-close"
          aria-label="关闭额度提醒"
          data-testid="quota-alert-close-btn"
          onClick={handleDismiss}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
});
