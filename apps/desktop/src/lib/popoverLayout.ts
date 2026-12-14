const POPOVER_VIEWPORT_MARGIN_PX = 8;
const POPOVER_ANCHOR_GAP_PX = 6;
export const DEFAULT_POPOVER_WIDTH_PX = 386;
const MIN_POPOVER_WIDTH_PX = 264;
export const DEFAULT_POPOVER_MAX_HEIGHT_PX = 440;
export const SWARM_HIVE_POPOVER_MAX_HEIGHT_PX = 600;
const MIN_USABLE_POPOVER_HEIGHT_PX = 220;

export interface PopoverPos {
  top: number;
  left: number;
  maxWidth: number;
  maxHeight: number;
}

export function clampPopoverPos(
  rect: Pick<DOMRect, "top" | "bottom" | "right">,
  menuWidth = DEFAULT_POPOVER_WIDTH_PX,
  preferredMaxHeight = DEFAULT_POPOVER_MAX_HEIGHT_PX,
  viewport?: { width: number; height: number },
): PopoverPos {
  const vw = viewport?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
  const vh = viewport?.height ?? (typeof window !== "undefined" ? window.innerHeight : 800);
  const width = Math.min(menuWidth, Math.max(MIN_POPOVER_WIDTH_PX, vw - POPOVER_VIEWPORT_MARGIN_PX * 2));
  const left = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(vw - width - POPOVER_VIEWPORT_MARGIN_PX, rect.right - width));

  const viewportMaxHeight = Math.max(120, vh - POPOVER_VIEWPORT_MARGIN_PX * 2);
  const desiredMaxHeight = Math.min(preferredMaxHeight, viewportMaxHeight);

  const belowTop = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.round(rect.bottom + POPOVER_ANCHOR_GAP_PX));
  const availBelow = Math.max(0, vh - POPOVER_VIEWPORT_MARGIN_PX - belowTop);

  const aboveBottom = Math.min(vh - POPOVER_VIEWPORT_MARGIN_PX, Math.round(rect.top - POPOVER_ANCHOR_GAP_PX));
  const availAbove = Math.max(0, aboveBottom - POPOVER_VIEWPORT_MARGIN_PX);

  let top: number;
  let maxHeight: number;

  if (availBelow >= desiredMaxHeight) {
    top = belowTop;
    maxHeight = desiredMaxHeight;
  } else if (availAbove >= desiredMaxHeight) {
    maxHeight = desiredMaxHeight;
    top = Math.max(POPOVER_VIEWPORT_MARGIN_PX, aboveBottom - maxHeight);
  } else if (availBelow >= availAbove && availBelow >= Math.min(MIN_USABLE_POPOVER_HEIGHT_PX, viewportMaxHeight)) {
    top = belowTop;
    maxHeight = availBelow;
  } else if (availAbove > availBelow && availAbove >= Math.min(MIN_USABLE_POPOVER_HEIGHT_PX, viewportMaxHeight)) {
    maxHeight = availAbove;
    top = Math.max(POPOVER_VIEWPORT_MARGIN_PX, aboveBottom - maxHeight);
  } else {
    maxHeight = desiredMaxHeight;
    top = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(belowTop, vh - POPOVER_VIEWPORT_MARGIN_PX - maxHeight));
    maxHeight = Math.max(120, Math.min(maxHeight, vh - POPOVER_VIEWPORT_MARGIN_PX - top));
  }

  return { top, left, maxWidth: width, maxHeight };
}

const TRAY_MARGIN_PX = 8;
const TRAY_MIN_WIDTH_PX = 160;

export function computeAvatarTrayBounds(
  anchorRect: { left: number; width: number },
  containerRect: { left: number; right: number },
  viewportWidth: number,
  naturalWidth: number,
): { maxWidth: number; shiftX: number } {
  const safeLeft = Math.max(TRAY_MARGIN_PX, Math.round(containerRect.left) + TRAY_MARGIN_PX);
  const safeRight = Math.min(viewportWidth - TRAY_MARGIN_PX, Math.round(containerRect.right) - TRAY_MARGIN_PX);
  const maxWidth = Math.max(TRAY_MIN_WIDTH_PX, safeRight - safeLeft);
  const renderedWidth = Math.min(naturalWidth, maxWidth);
  const centerX = anchorRect.left + anchorRect.width / 2;
  const rawLeft = centerX - renderedWidth / 2;
  const clampedLeft = Math.max(safeLeft, Math.min(safeRight - renderedWidth, rawLeft));
  return { maxWidth, shiftX: Math.round(clampedLeft - rawLeft) };
}
