/**
 * Unified Top-Left CoreGraphics logical coordinate transforms for multi-display,
 * mixed-DPI Retina screens, SCStream `contentRect`/`contentScale` window frames,
 * Bottom-Left Vision/AppKit boxes, and Rung 3 6x4 (+/-18% overlap) coarse regions.
 */
import {
  ACTION_CHAIN_GRID_COLS,
  ACTION_CHAIN_GRID_OVERLAP_RATIO,
  ACTION_CHAIN_GRID_ROWS,
} from "@herdr-pocket/protocol";

export interface LogicalRect {
  /** Top-left X in global logical points (may be negative on left secondary displays). */
  x: number;
  /** Top-left Y in global logical points (may be negative on upper secondary displays). */
  y: number;
  width: number;
  height: number;
}

export interface FrameGeometry {
  /** Global Top-Left logical rectangle of the captured window or display. */
  logicalBounds: LogicalRect;
  /** Captured image width in pixels. */
  imageWidth: number;
  /** Captured image height in pixels. */
  imageHeight: number;
  /** Optional SCStream contentRect in pixels inside the captured buffer (trims window shadow). */
  contentRectPx?: { x: number; y: number; width: number; height: number };
  /** Effective backing scale factor (e.g. 1, 2, 3); derived from image/logical ratio when omitted. */
  contentScale?: number;
}

export interface NormalizedBox {
  /** Left fraction in [0, 1]. */
  x: number;
  /** Top fraction in [0, 1] (Top-Left origin). */
  y: number;
  /** Width fraction in (0, 1]. */
  width: number;
  /** Height fraction in (0, 1]. */
  height: number;
}

export interface VisionBottomLeftBox {
  /** Left fraction in [0, 1]. */
  x: number;
  /** Bottom-origin Y fraction in [0, 1] (as returned by Apple Vision VNRecognizeTextRequest). */
  y: number;
  /** Width fraction in (0, 1]. */
  width: number;
  /** Height fraction in (0, 1]. */
  height: number;
}

export interface CoarseGridCell {
  ref: string;
  index: number;
  row: number;
  col: number;
  label: string;
  /** Normalized Top-Left region inside the parent capture frame, including +/- overlap margin. */
  region: NormalizedBox;
  /** Core non-overlapping cell center in normalized [0, 1] coordinates. */
  centerNorm: { x: number; y: number };
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Converts a Bottom-Left AppKit/NSScreen rectangle to Top-Left CoreGraphics global logical points.
 * `y_cg = primaryDisplayLogicalHeight - (nsRect.y + nsRect.height)`.
 */
export function appKitRectToCgTopLeft(
  nsRect: LogicalRect,
  primaryDisplayLogicalHeight: number,
): LogicalRect {
  return {
    x: nsRect.x,
    y: primaryDisplayLogicalHeight - (nsRect.y + nsRect.height),
    width: Math.max(0, nsRect.width),
    height: Math.max(0, nsRect.height),
  };
}

/**
 * Converts a Bottom-Left normalized Apple Vision OCR box (`0..1`) into Top-Left pixel coordinates
 * within an image of `(imageWidth, imageHeight)`.
 * `y_px = (1.0 - box.y - box.height) * imageHeight`.
 */
export function visionBottomLeftBoxToImagePx(
  box: VisionBottomLeftBox,
  imageWidth: number,
  imageHeight: number,
): { x: number; y: number; width: number; height: number } {
  const safeW = Math.max(1, imageWidth);
  const safeH = Math.max(1, imageHeight);
  const x = clamp01(box.x) * safeW;
  const y = clamp01(1 - box.y - box.height) * safeH;
  const width = Math.max(0, Math.min(safeW - x, clamp01(box.width) * safeW));
  const height = Math.max(0, Math.min(safeH - y, clamp01(box.height) * safeH));
  return { x, y, width, height };
}

/**
 * Maps a Top-Left pixel point inside a captured frame (accounting for optional SCStream
 * `contentRectPx` shadow trim and per-display mixed DPI) into global Top-Left CG logical points.
 *
 * Strictly per-frame affine — NEVER uses a single global `mainScale`, so mixed 1x/2x/3x
 * multi-display setups and negative left/top monitor origins stay accurate to < 0.5 pt.
 */
export function imagePixelToGlobalLogical(
  geometry: FrameGeometry,
  px: number,
  py: number,
): { x: number; y: number } {
  const { logicalBounds, imageWidth, imageHeight, contentRectPx } = geometry;
  const safeImgW = Math.max(1, imageWidth);
  const safeImgH = Math.max(1, imageHeight);
  const activeRect =
    contentRectPx && contentRectPx.width > 0 && contentRectPx.height > 0
      ? contentRectPx
      : { x: 0, y: 0, width: safeImgW, height: safeImgH };

  const relX = clamp01((px - activeRect.x) / activeRect.width);
  const relY = clamp01((py - activeRect.y) / activeRect.height);

  return {
    x: logicalBounds.x + relX * logicalBounds.width,
    y: logicalBounds.y + relY * logicalBounds.height,
  };
}

/**
 * Inverse transform: maps a global Top-Left CG logical point into captured image pixels.
 */
export function globalLogicalToImagePixel(
  geometry: FrameGeometry,
  gx: number,
  gy: number,
): { px: number; py: number } {
  const { logicalBounds, imageWidth, imageHeight, contentRectPx } = geometry;
  const safeLogicalW = Math.max(1e-6, logicalBounds.width);
  const safeLogicalH = Math.max(1e-6, logicalBounds.height);
  const activeRect =
    contentRectPx && contentRectPx.width > 0 && contentRectPx.height > 0
      ? contentRectPx
      : { x: 0, y: 0, width: Math.max(1, imageWidth), height: Math.max(1, imageHeight) };

  const relX = clamp01((gx - logicalBounds.x) / safeLogicalW);
  const relY = clamp01((gy - logicalBounds.y) / safeLogicalH);
  return {
    px: activeRect.x + relX * activeRect.width,
    py: activeRect.y + relY * activeRect.height,
  };
}

/**
 * Maps a Top-Left pixel rectangle inside a captured frame to a global Top-Left CG logical rect.
 */
export function imageRectToGlobalLogical(
  geometry: FrameGeometry,
  rectPx: { x: number; y: number; width: number; height: number },
): LogicalRect {
  const tl = imagePixelToGlobalLogical(geometry, rectPx.x, rectPx.y);
  const br = imagePixelToGlobalLogical(geometry, rectPx.x + rectPx.width, rectPx.y + rectPx.height);
  return {
    x: tl.x,
    y: tl.y,
    width: Math.max(0, br.x - tl.x),
    height: Math.max(0, br.y - tl.y),
  };
}

/**
 * Maps a Bottom-Left Apple Vision normalized box directly to global Top-Left CG logical rect.
 */
export function visionBottomLeftBoxToGlobalLogical(
  geometry: FrameGeometry,
  box: VisionBottomLeftBox,
): LogicalRect {
  const pxRect = visionBottomLeftBoxToImagePx(box, geometry.imageWidth, geometry.imageHeight);
  return imageRectToGlobalLogical(geometry, pxRect);
}

/**
 * Maps normalized `[0, 1]` coordinates inside a `LogicalRect` to global Top-Left logical points.
 */
export function normalizedToGlobalLogical(
  bounds: LogicalRect,
  nx: number,
  ny: number,
): { x: number; y: number } {
  return {
    x: bounds.x + clamp01(nx) * bounds.width,
    y: bounds.y + clamp01(ny) * bounds.height,
  };
}

/**
 * Computes intersection area between two rectangles (`0` when disjoint).
 */
export function rectIntersectionArea(a: LogicalRect, b: LogicalRect): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

/**
 * Computes Intersection-over-Union (IoU) for two rectangles.
 */
export function rectIoU(a: LogicalRect, b: LogicalRect): number {
  const inter = rectIntersectionArea(a, b);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.width) * Math.max(0, a.height);
  const areaB = Math.max(0, b.width) * Math.max(0, b.height);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Returns the logical center point of a rectangle.
 */
export function rectCenter(rect: LogicalRect): { x: number; y: number } {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

/**
 * Builds Rung 3 coarse 6x4 (24 cells, +/-18% overlap) grid cells within `parentRegion`.
 * Used strictly as fallback to crop & re-run local Auto-SoM contour/OCR snapping when
 * Rung 0 (AX), Rung 1 (full-frame Auto-SoM), and Rung 2 (Tier-2 pixel grounder) are unavailable.
 */
export function buildCoarseOverlapGrid(
  parentRegion: NormalizedBox = { x: 0, y: 0, width: 1, height: 1 },
  cols = ACTION_CHAIN_GRID_COLS,
  rows = ACTION_CHAIN_GRID_ROWS,
  overlapRatio = ACTION_CHAIN_GRID_OVERLAP_RATIO,
): CoarseGridCell[] {
  const safeCols = Math.max(1, Math.round(cols));
  const safeRows = Math.max(1, Math.round(rows));
  const cellW = parentRegion.width / safeCols;
  const cellH = parentRegion.height / safeRows;
  const padX = cellW * Math.max(0, overlapRatio);
  const padY = cellH * Math.max(0, overlapRatio);

  const cells: CoarseGridCell[] = [];
  let idx = 0;
  for (let r = 0; r < safeRows; r += 1) {
    for (let c = 0; c < safeCols; c += 1) {
      idx += 1;
      const coreX = parentRegion.x + c * cellW;
      const coreY = parentRegion.y + r * cellH;
      const rx0 = clamp01(coreX - padX);
      const ry0 = clamp01(coreY - padY);
      const rx1 = clamp01(coreX + cellW + padX);
      const ry1 = clamp01(coreY + cellH + padY);
      cells.push({
        ref: `@g${idx}`,
        index: idx,
        row: r + 1,
        col: c + 1,
        label: `R${r + 1}C${c + 1}`,
        region: {
          x: rx0,
          y: ry0,
          width: Math.max(1e-4, rx1 - rx0),
          height: Math.max(1e-4, ry1 - ry0),
        },
        centerNorm: {
          x: clamp01(coreX + cellW / 2),
          y: clamp01(coreY + cellH / 2),
        },
      });
    }
  }
  return cells;
}
