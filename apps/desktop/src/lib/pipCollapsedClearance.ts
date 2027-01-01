/**
 * Pure layout & clearance helpers for SessionPortalPiP.
 * Extracted so SessionPortalPiP stays strictly under its file-size ratchet cap
 * and collapsed PiP dock clearance can be tested deterministically without DOM scraping.
 */

export const PIP_MIN_W = 188;
export const PIP_MAX_W = 880;
export const PIP_MIN_H = 144;
export const PIP_MAX_H = 680;
export const PIP_MARGIN = 10;
export const PIP_DEFAULT_W = 328;
export const PIP_DEFAULT_H = 224;

export const PIP_COLLAPSED_DEFAULT_HEIGHT_PX = 34;
export const PIP_COLLAPSED_MIN_HEIGHT_PX = 28;
export const PIP_COLLAPSED_TOP_COMPACT_PX = 10;
export const PIP_COLLAPSED_TOP_DEFAULT_PX = 14;
export const PIP_COLLAPSED_CLEARANCE_GAP_PX = 8;

export const PIP_COLLAPSED_DOCK_ATTR = "data-pip-collapsed-dock";
export const PIP_COLLAPSED_CLEAR_CSS_VAR = "--pip-collapsed-clear-top";

export function clampPipSize(
  w: number,
  h: number,
  parentW?: number,
  parentH?: number,
): { w: number; h: number } {
  const boundW =
    parentW && parentW > 0
      ? parentW
      : typeof window !== "undefined"
        ? window.innerWidth
        : PIP_MAX_W;
  const boundH =
    parentH && parentH > 0
      ? parentH
      : typeof window !== "undefined"
        ? window.innerHeight
        : PIP_MAX_H;
  const minW = Math.min(PIP_MIN_W, Math.max(116, boundW - PIP_MARGIN * 2));
  const minH = Math.min(PIP_MIN_H, Math.max(100, boundH - PIP_MARGIN * 2));
  const maxW = Math.min(PIP_MAX_W, Math.max(minW, boundW - PIP_MARGIN * 2));
  const maxH = Math.min(PIP_MAX_H, Math.max(minH, boundH - PIP_MARGIN * 2));
  return {
    w: Math.round(Math.max(minW, Math.min(maxW, w))),
    h: Math.round(Math.max(minH, Math.min(maxH, h))),
  };
}

export function clampPipPos(
  x: number,
  y: number,
  w: number,
  h: number,
  parentW?: number,
  parentH?: number,
): { x: number; y: number } {
  const vw = parentW && parentW > 0 ? parentW : typeof window !== "undefined" ? window.innerWidth : 0;
  const vh = parentH && parentH > 0 ? parentH : typeof window !== "undefined" ? window.innerHeight : 0;
  if (vw <= 0 || vh <= 0) {
    return { x: Math.round(Math.max(PIP_MARGIN, x)), y: Math.round(Math.max(PIP_MARGIN, y)) };
  }
  const maxX = Math.max(PIP_MARGIN, vw - w - PIP_MARGIN);
  const maxY = Math.max(PIP_MARGIN, vh - h - PIP_MARGIN);
  return {
    x: Math.round(Math.max(PIP_MARGIN, Math.min(maxX, x))),
    y: Math.round(Math.max(PIP_MARGIN, Math.min(maxY, y))),
  };
}

export interface CollapsedPipClearanceInput {
  readonly visible: boolean;
  readonly hasItems: boolean;
  readonly collapsed: boolean;
  readonly isTuckedToHeader: boolean;
  readonly mode: "chat" | "term";
  readonly isDragged: boolean;
  readonly hasSecondaryTopOffset: boolean;
  readonly insideMobileShell: boolean;
}

/**
 * Reserves real top clearance above `.chat-pane-layer.is-active` when a docked collapsed
 * SessionPortalPiP pill shares a desktop chat pane, so the first visible message row never
 * slides behind the pill even when the chat scroll view is pinned to the bottom.
 */
export function shouldReserveCollapsedPipClearance(
  input: CollapsedPipClearanceInput,
): boolean {
  if (!input.visible || !input.hasItems) return false;
  if (!input.collapsed || input.isTuckedToHeader) return false;
  if (input.mode !== "chat") return false;
  if (input.isDragged || input.hasSecondaryTopOffset) return false;
  if (input.insideMobileShell) return false;
  return true;
}

export function computeCollapsedPipClearancePx(
  measuredHeightPx: number,
  isCompactPane: boolean,
): number {
  const safeHeight = Number.isFinite(measuredHeightPx) && measuredHeightPx > 0
    ? measuredHeightPx
    : PIP_COLLAPSED_DEFAULT_HEIGHT_PX;
  const topOffset = isCompactPane
    ? PIP_COLLAPSED_TOP_COMPACT_PX
    : PIP_COLLAPSED_TOP_DEFAULT_PX;
  return topOffset + Math.max(PIP_COLLAPSED_MIN_HEIGHT_PX, Math.ceil(safeHeight)) + PIP_COLLAPSED_CLEARANCE_GAP_PX;
}
