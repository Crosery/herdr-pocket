/**
 * Zero-burden OpenCU (`Daily-AC/opencu`, MIT) detail panel for Desktop & HarmonyOS Settings.
 * Displays one clear top CTA, plain-language engine/OCR/virtual-desktop readiness pills,
 * scoped window-move consent switch, plain-language diagnosis with 1-tap recovery, and collapsed `高级命令行`.
 */
import type { CSSProperties } from "react";
import { Check, Copy, Download, FolderSearch, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, Stethoscope, Wrench } from "lucide-react";
import { COMPUTER_USE_CLI_SNIPPETS, OPENCU_UPSTREAM } from "../lib/extensions";
import { PocketBadge, PocketButton, PocketCard, PocketSelect, PocketSwitch } from "./PocketUI";
import {
  WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE,
  formatOpenCuDiagnosisItem,
  resolveLiveOpenCuVersion,
  resolveOpenCuCapabilities,
  resolveOpenCuPrimaryAction,
  resolveWindowMoveConsentState,
  type OpenCuDiagnosisRecoveryAction,
  type OpenCuDoctorCheck,
  type OpenCuDoctorLike,
  type OpenCuRepairIntent,
  type OpenCuStatusLike,
} from "../views/settings/openCuUiHelper";

export interface OpenCuHostOption {
  id: string;
  name: string;
  online: boolean;
  isLocal: boolean;
}

export interface OpenCuZeroBurdenPanelProps {
  hostDevices: readonly OpenCuHostOption[];
  targetHostId: string;
  targetHostName: string;
  targetHostOnline: boolean;
  checked: boolean;
  toggleDisabled: boolean;
  cuStatus: OpenCuStatusLike | null;
  cuStatusError: string | null;
  cuDoctor: OpenCuDoctorLike | null;
  doctorChecks: readonly OpenCuDoctorCheck[];
  activeSessionCount: number;
  cuNeedsSetup: boolean;
  cuSetupNote: string | null;
  cuBusy: "status" | "install" | "doctor" | "setup" | "toggle" | "consent" | null;
  windowMoveConsentFallback?: boolean;
  windowMoveConsentNotice: string | null;
  copiedSnippetId: string | null;
  setupCardTestId?: string;
  onSelectHost: (hostId: string) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onEnableAndReady: () => void;
  onRepair: (intent: OpenCuRepairIntent) => void;
  onInstallOrUpdate: () => void;
  onSetup: (action: "all" | "accessibility" | "screen_recording" | "reveal_app" | "agent_desktop", openSettings: boolean) => void;
  onDoctor: () => void;
  onRefreshStatus: () => void;
  onToggleWindowMoveConsent: (next: boolean) => void;
  onCopySnippet: (id: string, command: string) => void;
  onBack: () => void;
}

const COL_12: CSSProperties = { display: "flex", flexDirection: "column", gap: 12 };
const COL_8: CSSProperties = { display: "flex", flexDirection: "column", gap: 8 };
const ROW_BETWEEN: CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" };
const ROW_6: CSSProperties = { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" };
const ROW_8: CSSProperties = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" };
const SURFACE_BOX: CSSProperties = { padding: "8px 10px", borderRadius: 8, background: "var(--surface-2)", border: "1px solid var(--divider)" };
const CODE_BOX: CSSProperties = {
  fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--ink)", background: "var(--surface)",
  border: "1px solid var(--divider)", borderRadius: 6, padding: "5px 8px", overflowWrap: "anywhere",
};
const MUTED_COPY: CSSProperties = { fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)", lineHeight: 1.5 };
const TITLE_MD: CSSProperties = { fontSize: "calc(13px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" };
const TITLE_SM: CSSProperties = { fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" };

export function OpenCuZeroBurdenPanel({
  hostDevices,
  targetHostId,
  targetHostName,
  targetHostOnline,
  checked,
  toggleDisabled,
  cuStatus,
  cuStatusError,
  cuDoctor,
  doctorChecks,
  activeSessionCount,
  cuNeedsSetup,
  cuSetupNote,
  cuBusy,
  windowMoveConsentFallback,
  windowMoveConsentNotice,
  copiedSnippetId,
  setupCardTestId = "opencu-setup-card",
  onSelectHost,
  onToggleEnabled,
  onEnableAndReady,
  onRepair,
  onInstallOrUpdate,
  onSetup,
  onDoctor,
  onRefreshStatus,
  onToggleWindowMoveConsent,
  onCopySnippet,
  onBack,
}: OpenCuZeroBurdenPanelProps) {
  const capabilities = resolveOpenCuCapabilities({ enabled: checked, cuStatus, cuDoctor, needsSetup: cuNeedsSetup });
  const primaryAction = resolveOpenCuPrimaryAction({
    hostOnline: targetHostOnline, enabled: checked, cuStatus, cuDoctor, needsSetup: cuNeedsSetup, statusError: cuStatusError,
  });
  const consentState = resolveWindowMoveConsentState(cuStatus, windowMoveConsentFallback);
  const diagnosisItems = doctorChecks.map((chk) => formatOpenCuDiagnosisItem(chk, cuDoctor?.platform));
  const fixCommands = diagnosisItems.filter((item) => Boolean(item.fixCommand));
  const latestVer = cuStatus?.latestVersion?.trim().replace(/^v+/i, "") ?? "";

  const handleDiagnosisRecovery = (action: OpenCuDiagnosisRecoveryAction) => {
    if (action === "setup_all") onSetup("all", true);
    else if (action === "setup_agent_desktop") onSetup("agent_desktop", true);
    else if (action === "install" || action === "reinstall") onInstallOrUpdate();
    else onDoctor();
  };

  return (
    <div style={COL_12}>
      <PocketCard soft>
        <div data-testid="opencu-zero-burden-hero" style={{ ...ROW_BETWEEN, gap: 12 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: "1 1 240px" }}>
            <div style={ROW_6}>
              <PocketBadge tone={primaryAction.badgeTone}>{primaryAction.badgeLabel}</PocketBadge>
              {capabilities.refreshing ? (
                <span data-testid="opencu-refreshing-badge">
                  <PocketBadge tone="sky">刷新中…</PocketBadge>
                </span>
              ) : null}
            </div>
            <div style={{ fontSize: "calc(13.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>{primaryAction.headline}</div>
            <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", lineHeight: 1.5 }}>{primaryAction.description}</div>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            {primaryAction.ctaKind === "enable_and_ready" ? (
              <PocketButton size="sm" variant="primary" data-testid="opencu-primary-cta" disabled={cuBusy !== null || !targetHostOnline} onClick={onEnableAndReady}>
                <Sparkles size={13} />
                {cuBusy === "install" || cuBusy === "setup" || cuBusy === "toggle" ? "正在就绪…" : primaryAction.ctaLabel}
              </PocketButton>
            ) : primaryAction.ctaKind === "repair" ? (
              <PocketButton size="sm" variant="primary" data-testid="opencu-primary-cta" disabled={cuBusy !== null || !targetHostOnline} onClick={() => onRepair(primaryAction.repairIntent ?? "setup")}>
                <Wrench size={13} />
                {cuBusy !== null ? "处理中…" : primaryAction.ctaLabel}
              </PocketButton>
            ) : primaryAction.ctaKind === "ready" ? (
              <span data-testid="opencu-ready-badge">
                <PocketBadge tone="mint">
                  <ShieldCheck size={12} />
                  已就绪
                </PocketBadge>
              </span>
            ) : null}
          </div>
        </div>
      </PocketCard>

      <PocketCard>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={ROW_BETWEEN}>
            <span style={TITLE_MD}>主机运行时状态</span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {hostDevices.length > 1 ? (
                <PocketSelect
                  size="sm"
                  ariaLabel="选择 OpenCU 目标主机"
                  value={targetHostId}
                  options={hostDevices.map((d) => ({ value: d.id, label: d.name || d.id, badge: d.isLocal ? "本机" : d.online ? "在线" : "离线" }))}
                  onValueChange={onSelectHost}
                />
              ) : targetHostId ? (
                <PocketBadge tone={targetHostOnline ? "mint" : "neutral"}>
                  {targetHostName || targetHostId}{targetHostOnline ? " · 在线" : " · 离线"}
                </PocketBadge>
              ) : (
                <PocketBadge tone="neutral">未连接主机</PocketBadge>
              )}
              <PocketSwitch checked={checked} disabled={toggleDisabled} label="启用跨端桌面操控 (OpenCU)" onCheckedChange={onToggleEnabled} />
            </div>
          </div>

          {cuStatus ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)" }}>
              <div data-testid="opencu-runtime-badges" style={ROW_6}>
                <PocketBadge tone={cuStatus.installed ? "mint" : "neutral"}>
                  {cuStatus.installed ? `已安装 v${resolveLiveOpenCuVersion(cuStatus, OPENCU_UPSTREAM.version)}` : "运行时未安装"}
                </PocketBadge>
                <span data-testid="opencu-engine-pill">
                  <PocketBadge tone={cuStatus.installed ? "mint" : "neutral"}>{capabilities.engineLabel}</PocketBadge>
                </span>
                {cuStatus.runtimeMode === "pure-swift" ? <PocketBadge tone="mint">原生 Swift 引擎</PocketBadge> : null}
                <span data-testid="opencu-vision-ocr-pill">
                  <PocketBadge tone={capabilities.visionOcrReady ? "mint" : "neutral"}>{capabilities.visionOcrLabel}</PocketBadge>
                </span>
                <span data-testid="opencu-virtual-desktop-pill">
                  <PocketBadge tone={capabilities.virtualDesktopReady ? "mint" : "neutral"}>{capabilities.virtualDesktopLabel}</PocketBadge>
                </span>
                {cuStatus.autoUpdateEnabled !== false && cuStatus.source !== "system" ? <PocketBadge tone="sky">自动跟随上游最新</PocketBadge> : null}
                {cuStatus.updateAvailable && latestVer ? <PocketBadge tone="warn">可更新至 v{latestVer}</PocketBadge> : null}
                <PocketBadge tone="neutral">{cuStatus.platform}/{cuStatus.arch}</PocketBadge>
                {cuStatus.androidAdbAvailable ? <PocketBadge tone="sky">Android ADB</PocketBadge> : null}
                {activeSessionCount > 0 ? <PocketBadge tone="mint">活跃会话 {activeSessionCount}</PocketBadge> : null}
              </div>
              {cuStatus.note ? <div>{cuStatus.note}</div> : null}
            </div>
          ) : (
            <div style={{ ...ROW_BETWEEN, fontSize: "calc(12px * var(--ts, 1))", color: "var(--faint)" }}>
              <span>
                {!targetHostOnline
                  ? "请先连接在线主机，再查看或开启本地桌面操控。"
                  : cuStatusError
                    ? `状态检测提示：${cuStatusError}`
                    : "正在检查主机 OpenCU 运行时状态…"}
              </span>
              {targetHostOnline && cuStatusError ? (
                <PocketButton size="sm" variant="soft" disabled={cuBusy !== null} onClick={onRefreshStatus}>重新检测</PocketButton>
              ) : null}
            </div>
          )}

          <div style={ROW_8}>
            {cuStatus?.updateAvailable && latestVer ? (
              <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={onInstallOrUpdate}>
                <Download size={13} />
                {cuBusy === "install" ? "更新中…" : `一键更新至 v${latestVer}`}
              </PocketButton>
            ) : cuStatus?.installed ? (
              <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={onInstallOrUpdate}>
                <Download size={13} />
                {cuBusy === "install" ? "校验中…" : "更新 OpenCU 运行时"}
              </PocketButton>
            ) : null}
            {cuStatus?.installed ? (
              <PocketButton size="sm" variant={cuNeedsSetup ? "primary" : "soft"} disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("all", true)}>
                <Wrench size={13} />
                {cuBusy === "setup" ? "启动授权中…" : "权限授权"}
              </PocketButton>
            ) : null}
            <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={onDoctor}>
              <Stethoscope size={13} />
              {cuBusy === "doctor" ? "诊断中…" : "环境诊断"}
            </PocketButton>
            <PocketButton size="sm" variant="ghost" disabled={cuBusy !== null || !targetHostOnline} onClick={onRefreshStatus}>
              <RefreshCw size={13} />
              刷新状态
            </PocketButton>
          </div>
        </div>
      </PocketCard>

      <PocketCard>
        <div data-testid="opencu-window-move-consent-card" style={COL_8}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
              <div style={ROW_6}>
                <span style={TITLE_MD}>自动记住允许窗口移入助理桌面</span>
                <span data-testid="opencu-window-move-consent-state">
                  <PocketBadge tone={consentState.state === "enabled" ? "mint" : "neutral"}>{consentState.statusLabel}</PocketBadge>
                </span>
              </div>
              <span style={MUTED_COPY}>{WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE}</span>
            </div>
            <PocketSwitch
              checked={consentState.checked}
              disabled={cuBusy === "consent" || !targetHostOnline}
              label="自动记住允许窗口移入助理桌面"
              data-testid="opencu-window-move-consent-switch"
              onCheckedChange={onToggleWindowMoveConsent}
            />
          </div>
          {windowMoveConsentNotice ? (
            <div data-testid="opencu-window-move-consent-notice" style={{ ...SURFACE_BOX, ...MUTED_COPY }}>
              {windowMoveConsentNotice}
            </div>
          ) : null}
        </div>
      </PocketCard>

      {cuStatus?.installed && (cuNeedsSetup || Boolean(cuSetupNote)) ? (
        <PocketCard soft>
          <div data-testid={setupCardTestId} style={COL_8}>
            <div style={ROW_BETWEEN}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, ...TITLE_SM }}>
                {cuNeedsSetup ? <ShieldAlert size={14} style={{ color: "var(--accent-text)" }} /> : <ShieldCheck size={14} style={{ color: "var(--mint-text)" }} />}
                系统权限与桌面准备
              </span>
              <PocketBadge tone={cuNeedsSetup ? "warn" : "mint"}>{cuNeedsSetup ? "等待系统授权 · 自动检测中" : "权限已就绪"}</PocketBadge>
            </div>
            <div style={MUTED_COPY}>
              {cuSetupNote ||
                (cuStatus.platform === "macos"
                  ? "请在系统设置中为 OpenCU.app 开启「辅助功能」和「屏幕录制」，点击下方按钮即可打开授权。"
                  : cuStatus.platform === "windows"
                    ? "如需使用 Windows 后台虚拟桌面隔离操控，点击下方按钮执行一次性虚拟桌面初始化向导。"
                    : "请结合下方环境诊断结果一键完成系统权限授权。")}
            </div>
            <div style={ROW_6}>
              <PocketButton size="sm" variant={cuNeedsSetup ? "primary" : "soft"} disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("all", true)}>
                <Wrench size={12.5} />
                {cuBusy === "setup" ? "正在启动…" : "一键运行向导并打开授权"}
              </PocketButton>
              {cuStatus.platform === "macos" ? (
                <>
                  <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("accessibility", true)}>打开辅助功能设置</PocketButton>
                  <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("screen_recording", true)}>打开屏幕录制设置</PocketButton>
                  <PocketButton size="sm" variant="ghost" disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("reveal_app", true)}>
                    <FolderSearch size={12.5} />
                    Finder 定位 OpenCU.app
                  </PocketButton>
                </>
              ) : null}
              {cuStatus.platform === "windows" ? (
                <PocketButton size="sm" variant="soft" disabled={cuBusy !== null || !targetHostOnline} onClick={() => onSetup("agent_desktop", true)}>初始化虚拟桌面</PocketButton>
              ) : null}
            </div>
          </div>
        </PocketCard>
      ) : null}

      {cuDoctor ? (
        <PocketCard>
          <div data-testid="opencu-diagnosis-card" style={COL_8}>
            <div style={ROW_BETWEEN}>
              <span style={TITLE_SM}>环境诊断结果</span>
              <PocketBadge tone={cuDoctor.ok ? "mint" : "warn"}>{cuDoctor.ok ? "全部通过" : "存在待处理项"}</PocketBadge>
            </div>
            {diagnosisItems.map((item) => (
              <div key={item.id} style={{ ...SURFACE_BOX, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
                  <div style={ROW_6}>
                    <span style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>{item.label}</span>
                    <PocketBadge tone={item.status === "ok" ? "mint" : item.status === "warn" ? "warn" : "blush"}>
                      {item.status === "ok" ? "正常" : item.status === "warn" ? "提示" : "需修复"}
                    </PocketBadge>
                  </div>
                  <span style={MUTED_COPY}>{item.plainDetail}</span>
                </div>
                {item.recoveryAction && item.recoveryLabel ? (
                  <PocketButton
                    size="sm"
                    variant="primary"
                    data-testid={`opencu-diag-recover-${item.id}`}
                    disabled={cuBusy !== null || !targetHostOnline}
                    onClick={() => handleDiagnosisRecovery(item.recoveryAction!)}
                  >
                    {item.recoveryLabel}
                  </PocketButton>
                ) : null}
              </div>
            ))}
          </div>
        </PocketCard>
      ) : null}

      <details className="mkt-detail-fold" data-testid="opencu-cli-snippets-details">
        <summary className="mkt-detail-fold-summary">高级命令行</summary>
        <div className="mkt-detail-fold-body">
          {cuStatus?.installPath ? (
            <div className="mono truncate" style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--faint)" }} title={cuStatus.installPath}>
              安装位置：{cuStatus.installPath}
            </div>
          ) : null}
          {fixCommands.map((item) => {
            const cmdId = `diag-fix-${item.id}`;
            const copied = copiedSnippetId === cmdId;
            return (
              <div key={cmdId} style={{ ...SURFACE_BOX, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={ROW_BETWEEN}>
                  <span style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>{item.label}（命令行修复）</span>
                  <PocketButton size="sm" variant="soft" onClick={() => onCopySnippet(cmdId, item.fixCommand!)}>
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    {copied ? "已复制" : "复制"}
                  </PocketButton>
                </div>
                <code className="mono" style={CODE_BOX}>{item.fixCommand}</code>
              </div>
            );
          })}
          {COMPUTER_USE_CLI_SNIPPETS.map((snippet) => {
            const copied = copiedSnippetId === snippet.id;
            return (
              <div key={snippet.id} style={{ ...SURFACE_BOX, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={ROW_BETWEEN}>
                  <span style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>{snippet.label}</span>
                  <PocketButton size="sm" variant="soft" onClick={() => onCopySnippet(snippet.id, snippet.command)}>
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    {copied ? "已复制" : "复制"}
                  </PocketButton>
                </div>
                <code className="mono" style={CODE_BOX}>{snippet.command}</code>
                <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>{snippet.note}</span>
              </div>
            );
          })}
        </div>
      </details>

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
        <PocketButton size="sm" variant="ghost" onClick={onBack}>返回扩展市场</PocketButton>
      </div>
    </div>
  );
}
