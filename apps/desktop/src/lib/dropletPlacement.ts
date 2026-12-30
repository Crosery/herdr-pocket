/**
 * Pure viewport-safe placement & mascot-avoidance solver for `PocketDroplet`.
 *
 * Prevents the in-window attention capsule from occluding the centered assistant
 * avatar anchor (`[data-anchor="asst-dot-mascot-anchor"]`) while keeping standard
 * top-center docking on non-assistant workspaces and clamping strictly inside
 * viewport bounds at every resolution.
 */

export interface DropletRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export type DropletAnchorMode = "top-center" | "top-right";

export interface DropletPlacementInput {
  viewportW: number;
  viewportH: number;
  dropletW?: number;
  dropletH?: number;
  mascotAnchorRect?: DropletRectLike | null;
  isAssistantStage?: boolean;
  topOffsetPx?: number;
}

export interface DropletPlacementResult {
  anchor: DropletAnchorMode;
  top: number;
  /** Center X when `anchor === "top-center"`, otherwise `null`. */
  left: number | null;
  /** Right inset when `anchor === "top-right"`, otherwise `null`. */
  right: number | null;
  maxWidth: number;
  avoidsMascot: boolean;
}

/** Standard top offset on workspace pages (clears `.v3-tabs`). */
export const DROPLET_TOP_CENTER_Y_PX = 46;
/** Safe top-right corner offset on centered-avatar assistant stage. */
export const DROPLET_SAFE_RIGHT_TOP_PX = 52;
/** Safe right edge inset when parked in top-right corner. */
export const DROPLET_SAFE_RIGHT_INSET_PX = 16;
/** Minimum margin from all 4 viewport edges so the pill never clips. */
export const DROPLET_VIEWPORT_MARGIN_PX = 16;
/** Maximum pill width in standard top-center layout. */
export const DROPLET_DEFAULT_MAX_WIDTH_PX = 520;
/** Maximum compact single-line pill width when parked in top-right corner. */
export const DROPLET_CORNER_MAX_WIDTH_PX = 360;
/** Minimum clearance gap kept between the droplet and centered mascot rect. */
export const DROPLET_AVOID_PAD_PX = 12;
/** Minimum usable width beside the centered mascot before dropping below it on narrow screens. */
export const DROPLET_MIN_SIDE_WIDTH_PX = 180;
/** Assumed default capsule height used for collision and viewport clamping before measurement. */
export const DROPLET_DEFAULT_HEIGHT_PX = 36;
/** Assumed default capsule width used for collision check before measurement. */
export const DROPLET_DEFAULT_WIDTH_PX = 340;
/** Fallback viewport dimensions when running outside a browser (SSR). */
const FALLBACK_VIEWPORT_W = 1280;
const FALLBACK_VIEWPORT_H = 800;
/** Minimum max-width floor so compact copy still shows tag + truncated title. */
const DROPLET_MIN_MAX_WIDTH_PX = 160;
/** Single-line character caps when parked in the compact corner slot. */
export const DROPLET_CORNER_SUBTITLE_MAX_CHARS = 24;

function sanitizePositive(val: number | undefined, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : fallback;
}

function clampNumber(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

export function isVisibleRect(rect?: DropletRectLike | null): rect is DropletRectLike {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.bottom) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** Returns true when two rects intersect after inflating `b` by `padPx`. */
export function rectsOverlapWithPad(
  a: DropletRectLike,
  b: DropletRectLike,
  padPx = DROPLET_AVOID_PAD_PX,
): boolean {
  return !(
    a.right <= b.left - padPx ||
    a.left >= b.right + padPx ||
    a.bottom <= b.top - padPx ||
    a.top >= b.bottom + padPx
  );
}

/**
 * Computes the guaranteed non-overlapping, viewport-clamped position for `PocketDroplet`.
 * - On the assistant stage or whenever a centered mascot anchor overlaps the top-center zone,
 *   docks cleanly to the top-right safe area (`top: 52px; right: 16px`) with compact width.
 * - On narrow viewports where the space right of the mascot is tighter than `DROPLET_MIN_SIDE_WIDTH_PX`,
 *   shifts `top` below `mascotAnchorRect.bottom + DROPLET_AVOID_PAD_PX` so zero occlusion holds even at 390px.
 */
export function computeDropletPlacement(input: DropletPlacementInput): DropletPlacementResult {
  const vw = sanitizePositive(input.viewportW, FALLBACK_VIEWPORT_W);
  const vh = sanitizePositive(input.viewportH, FALLBACK_VIEWPORT_H);
  const dropH = sanitizePositive(input.dropletH, DROPLET_DEFAULT_HEIGHT_PX);
  const maxViewportWidth = Math.max(DROPLET_MIN_MAX_WIDTH_PX, Math.floor(vw - DROPLET_VIEWPORT_MARGIN_PX * 2));
  const centerMaxWidth = Math.min(DROPLET_DEFAULT_MAX_WIDTH_PX, maxViewportWidth);
  const dropW = Math.min(sanitizePositive(input.dropletW, DROPLET_DEFAULT_WIDTH_PX), centerMaxWidth);
  const baseTop = clampNumber(
    typeof input.topOffsetPx === "number" && Number.isFinite(input.topOffsetPx)
      ? input.topOffsetPx
      : DROPLET_TOP_CENTER_Y_PX,
    DROPLET_VIEWPORT_MARGIN_PX,
    Math.max(DROPLET_VIEWPORT_MARGIN_PX, vh - dropH - DROPLET_VIEWPORT_MARGIN_PX),
  );

  const mascot = isVisibleRect(input.mascotAnchorRect) ? input.mascotAnchorRect : null;
  const centerCandidate: DropletRectLike = {
    left: (vw - dropW) / 2,
    top: baseTop,
    right: (vw + dropW) / 2,
    bottom: baseTop + dropH,
    width: dropW,
    height: dropH,
  };
  const mascotCollidesCenter = Boolean(mascot && rectsOverlapWithPad(centerCandidate, mascot));
  const shouldParkCorner = Boolean(input.isAssistantStage || mascotCollidesCenter);

  if (!shouldParkCorner) {
    return {
      anchor: "top-center",
      top: Math.round(baseTop),
      left: Math.round(vw / 2),
      right: null,
      maxWidth: centerMaxWidth,
      avoidsMascot: false,
    };
  }

  let cornerTop = DROPLET_SAFE_RIGHT_TOP_PX;
  let cornerMaxWidth = Math.min(DROPLET_CORNER_MAX_WIDTH_PX, maxViewportWidth);

  if (mascot) {
    const rightSpace = Math.floor(vw - (mascot.right + DROPLET_AVOID_PAD_PX) - DROPLET_SAFE_RIGHT_INSET_PX);
    if (rightSpace >= DROPLET_MIN_SIDE_WIDTH_PX) {
      cornerMaxWidth = Math.min(cornerMaxWidth, rightSpace);
    } else {
      // Narrow viewport: drop strictly beneath the mascot anchor so it never covers the avatar.
      cornerTop = Math.max(DROPLET_SAFE_RIGHT_TOP_PX, Math.ceil(mascot.bottom + DROPLET_AVOID_PAD_PX));
    }
  }

  const clampedTop = Math.round(
    clampNumber(
      cornerTop,
      DROPLET_VIEWPORT_MARGIN_PX,
      Math.max(DROPLET_VIEWPORT_MARGIN_PX, vh - dropH - DROPLET_VIEWPORT_MARGIN_PX),
    ),
  );

  return {
    anchor: "top-right",
    top: clampedTop,
    left: null,
    right: DROPLET_SAFE_RIGHT_INSET_PX,
    maxWidth: Math.max(DROPLET_MIN_MAX_WIDTH_PX, cornerMaxWidth),
    avoidsMascot: true,
  };
}

/**
 * Formats single-line droplet copy: collapses whitespace/newlines and keeps the top-right
 * corner variant ultra-concise while preserving full device + title disambiguation.
 */
export function formatDropletSingleLine(input: {
  deviceLabel?: string;
  title: string;
  subtitle?: string;
  compactCorner: boolean;
}): { titleText: string; subtitleText: string } {
  const cleanDevice = (input.deviceLabel ?? "").replace(/\s+/g, " ").trim();
  const cleanTitle = (input.title ?? "").replace(/\s+/g, " ").trim();
  const titleText = cleanDevice ? `${cleanDevice} · ${cleanTitle}` : cleanTitle;
  const cleanSub = (input.subtitle ?? "").replace(/\s+/g, " ").trim();
  if (!cleanSub || cleanSub === cleanTitle) {
    return { titleText, subtitleText: "" };
  }
  if (input.compactCorner && cleanSub.length > DROPLET_CORNER_SUBTITLE_MAX_CHARS) {
    return {
      titleText,
      subtitleText: `${cleanSub.slice(0, DROPLET_CORNER_SUBTITLE_MAX_CHARS - 1)}…`,
    };
  }
  return { titleText, subtitleText: cleanSub };
}
