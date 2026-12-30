import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ExternalLink, Eye, Hand, Info, MousePointer, OctagonX, Play } from "lucide-react";
import type { PortalComputerUseState, PortalItem } from "@herdr-pocket/protocol";
import { COMPUTER_USE_UPSTREAM_REPO, formatComputerUseModeLabel } from "../lib/aiBrowserPip";
import { openExternalUrl } from "../lib/bridge";
import { PocketButton } from "./PocketUI";

export type PortalCuAction = "takeover" | "resume" | "stop";

export interface PortalCuOwnershipBarProps {
  cu: PortalComputerUseState;
  testIdPrefix: "portal-modal" | "portal-tab";
  busy: boolean;
  isLocalPhysicalWindow: boolean;
  controlMode: "view" | "pointer" | "trackpad";
  stoppedNote?: ReactNode;
  attributionLabel?: string;
  /** Hides mode/targetApp pills when the surrounding tab chrome already displays them. */
  hideRedundantIdentity?: boolean;
  onToggleLocalPassthrough: () => void;
  onAction: (action: PortalCuAction) => void;
}

/**
 * Pure guard for allowed ownership transitions from Desktop/H5 controls.
 * Permits 1-click `resume` from BOTH `"user"` and `"agentHandoff"` so users
 * do not need a 2-step takeover->resume sequence after a handoff pause.
 */
export function canPerformPortalCuAction(
  ownership: PortalComputerUseState["ownership"],
  action: PortalCuAction,
): boolean {
  if (ownership === "stoppedByPerson") return false;
  if (action === "takeover") return ownership === "agentWorking" || ownership === "agentHandoff";
  if (action === "resume") return ownership === "user" || ownership === "agentHandoff";
  return true;
}

export function applyOptimisticCuOwnership(
  item: PortalItem,
  ownership: PortalComputerUseState["ownership"],
): PortalItem {
  if (!item.computerUse) return item;
  return {
    ...item,
    updatedAt: Date.now(),
    computerUse: {
      ...item.computerUse,
      ownership,
      ...(ownership !== "agentWorking" ? { cursor: undefined } : {}),
      ...(ownership !== "agentHandoff" ? { handoffReason: undefined } : {}),
    },
  };
}

export function formatPortalCuOwnershipStatus(ownership: PortalComputerUseState["ownership"]): {
  label: string;
  toneClass: string;
} {
  if (ownership === "stoppedByPerson") return { label: "已紧急停止", toneClass: " is-stopped" };
  if (ownership === "agentHandoff") return { label: "等你接管", toneClass: " is-handoff" };
  if (ownership === "agentWorking") return { label: "AI 操作中", toneClass: " is-working" };
  return { label: "已接管", toneClass: " is-user" };
}

export function PortalCuOwnershipBar({
  cu,
  testIdPrefix,
  busy,
  isLocalPhysicalWindow,
  controlMode,
  stoppedNote,
  attributionLabel = "Daily-AC/opencu · MIT",
  hideRedundantIdentity = false,
  onToggleLocalPassthrough,
  onAction,
}: PortalCuOwnershipBarProps) {
  const [infoOpen, setInfoOpen] = useState(false);
  const infoWrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!infoOpen) return;
    const onDown = (e: MouseEvent) => {
      if (infoWrapRef.current && !infoWrapRef.current.contains(e.target as Node)) setInfoOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setInfoOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [infoOpen]);

  const status = formatPortalCuOwnershipStatus(cu.ownership);
  const modeLabel = formatComputerUseModeLabel(cu.platform, cu.mode, cu.displayId);
  const canTakeover = canPerformPortalCuAction(cu.ownership, "takeover");
  const canResume = canPerformPortalCuAction(cu.ownership, "resume");
  const canStop = canPerformPortalCuAction(cu.ownership, "stop");
  const reasonText = cu.handoffReason || (cu.statusText && cu.statusText !== status.label ? cu.statusText : "");

  return (
    <div className="portal-cu-bar" data-testid={`${testIdPrefix}-cu-bar`}>
      <div className="portal-cu-group">
        <span className={`portal-cu-pill${status.toneClass}`}>{status.label}</span>
        {!hideRedundantIdentity ? <span className="portal-cu-pill">{modeLabel}</span> : null}
        {!hideRedundantIdentity && cu.targetApp ? <span className="portal-cu-pill mono">{cu.targetApp}</span> : null}
        {reasonText ? (
          <span className="portal-cu-pill truncate" title={reasonText} data-testid={`${testIdPrefix}-cu-reason`}>
            {reasonText}
          </span>
        ) : null}
        {cu.consentPending ? (
          <span
            className="portal-cu-pill is-handoff"
            title={cu.consentPending.windowTitle || cu.consentPending.app}
          >
            <AlertTriangle size={11} />
            <span>等待授权 · {cu.consentPending.app}</span>
          </span>
        ) : null}
      </div>
      <div className="portal-cu-group">
        {canTakeover ? (
          <PocketButton size="sm" variant="soft" disabled={busy} onClick={() => onAction("takeover")}>
            <Hand size={12} />
            <span>接管</span>
          </PocketButton>
        ) : null}
        {canResume ? (
          <PocketButton size="sm" variant="soft" disabled={busy} onClick={() => onAction("resume")}>
            <Play size={12} />
            <span>{cu.ownership === "agentHandoff" ? "继续执行" : "交还 AI"}</span>
          </PocketButton>
        ) : null}
        {cu.ownership === "stoppedByPerson" ? (
          stoppedNote ?? (
            <span className="portal-cu-pill is-stopped" data-testid={`${testIdPrefix}-cu-stopped-note`}>
              <OctagonX size={11} />
              <span>会话已人工急停，需重新发起</span>
            </span>
          )
        ) : null}
        {cu.ownership === "user" && isLocalPhysicalWindow ? (
          <PocketButton
            size="sm"
            variant={controlMode === "view" ? "soft" : "danger"}
            data-testid={`${testIdPrefix}-cu-local-passthrough`}
            title={
              controlMode === "view"
                ? "当前为本机只读预览（请直接切到目标窗口操作，防止抢实体鼠标）；点击可显式开启本机指针透传"
                : "已开启本机指针透传，点击恢复只读预览"
            }
            onClick={onToggleLocalPassthrough}
          >
            {controlMode === "view" ? <Eye size={12} /> : <MousePointer size={12} />}
            <span>{controlMode === "view" ? "本机只读 · 开启透传" : "本机透传中 · 恢复只读"}</span>
          </PocketButton>
        ) : null}
        {canStop ? (
          <PocketButton size="sm" variant="danger" disabled={busy} onClick={() => onAction("stop")}>
            <OctagonX size={12} />
            <span>停止</span>
          </PocketButton>
        ) : null}
        <div ref={infoWrapRef} style={{ position: "relative", display: "inline-flex" }}>
          <button
            type="button"
            className={`pk-icon-btn sm${infoOpen ? " is-active" : ""}`}
            title={`引擎来源：${attributionLabel}`}
            aria-label="关于开源驱动来源"
            aria-expanded={infoOpen}
            data-testid={`${testIdPrefix}-cu-info-btn`}
            onClick={() => setInfoOpen((v) => !v)}
          >
            <Info size={13} />
          </button>
          {infoOpen ? (
            <div
              role="dialog"
              aria-label="开源驱动信息"
              data-testid={`${testIdPrefix}-cu-info-popover`}
              style={{
                position: "absolute", right: 0, top: "calc(100% + 6px)", zIndex: 40, minWidth: 220,
                padding: "10px 12px", borderRadius: 10, background: "var(--panel)", border: "1px solid var(--line)",
                boxShadow: "0 10px 28px rgba(0,0,0,0.28)", display: "flex", flexDirection: "column", gap: 6,
              }}
            >
              <span style={{ fontSize: 11, color: "var(--ink-soft)" }}>桌面自动化开源驱动</span>
              <button
                type="button"
                className="portal-cu-attribution"
                style={{ justifyContent: "space-between", width: "100%" }}
                title={`Powered by ${attributionLabel}`}
                onClick={() => { setInfoOpen(false); void openExternalUrl(cu.upstreamRepoUrl || COMPUTER_USE_UPSTREAM_REPO); }}
              >
                <span>{attributionLabel}</span>
                <ExternalLink size={11} />
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
