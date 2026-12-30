import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import { RotateCcw } from "lucide-react";
import type { FreezeBannerState } from "../lib/portalFreezeWatch";
import { resolveFreezeNoticeLayoutMode } from "../lib/portalStageResilience";
import { PocketButton } from "./PocketUI";
import "../styles/portal-stage-notice.css";

function stopStagePropagation(e: ReactMouseEvent | ReactPointerEvent | ReactWheelEvent): void {
  e.stopPropagation();
}

export function PortalFreezeNotice({
  banner,
  stageWidth,
  stageHeight,
  placement,
  onReconnect,
}: {
  banner: FreezeBannerState;
  stageWidth: number;
  stageHeight: number;
  placement?: "top" | "bottom";
  onReconnect: () => void;
}) {
  const layoutMode = resolveFreezeNoticeLayoutMode(stageWidth, stageHeight);
  const resolvedPlacement = placement ?? (layoutMode === "compact" ? "bottom" : "top");
  const fullSummary = `${banner.title}：${banner.detail}`;

  return (
    <div
      className={`portal-freeze-notice is-${layoutMode} is-docked-${resolvedPlacement} is-cause-${banner.cause}`}
      role="status"
      aria-live="polite"
      aria-label={fullSummary}
      title={fullSummary}
      data-testid="portal-freeze-banner"
      data-layout={layoutMode}
      data-placement={resolvedPlacement}
      data-cause={banner.cause}
      onPointerDown={stopStagePropagation}
      onPointerMove={stopStagePropagation}
      onPointerUp={stopStagePropagation}
      onClick={stopStagePropagation}
      onWheel={stopStagePropagation}
    >
      <div className="portal-freeze-notice-body">
        <span className="portal-freeze-notice-dot" aria-hidden="true" />
        {layoutMode === "compact" ? (
          <span className="portal-freeze-notice-title">{banner.title}</span>
        ) : (
          <span className="portal-freeze-notice-text">
            <strong className="portal-freeze-notice-title">{banner.title}</strong>
            <span className="portal-freeze-notice-sep" aria-hidden="true">·</span>
            <span className="portal-freeze-notice-detail">{banner.detail}</span>
          </span>
        )}
      </div>
      <PocketButton
        size="sm"
        variant="soft"
        className="portal-freeze-notice-btn"
        onClick={(e) => {
          e.stopPropagation();
          onReconnect();
        }}
      >
        <RotateCcw size={layoutMode === "compact" ? 11 : 12} aria-hidden="true" />
        <span>重连画面</span>
      </PocketButton>
    </div>
  );
}
