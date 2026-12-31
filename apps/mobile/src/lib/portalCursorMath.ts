/**
 * Pure React-Native-free coordinate projection, unified rotated/zoomed/letterboxed
 * inverse transform, and smooth velocity-adaptive trackpad cursor math shared by
 * `MobileAiCursorOverlay` and `MobilePortalModal`.
 */
import type { BrowserCursorOverlay } from "@herdr-pocket/protocol";

export type MobileCursorOpKind = "click" | "dblclick" | "type" | "scroll" | "drag" | "hover" | "move";

export interface MobileAiCursorProjection {
  x: number;
  y: number;
  nx: number;
  ny: number;
  fromX?: number;
  fromY?: number;
  opKind: MobileCursorOpKind;
  label: string;
  targetBox?: { left: number; top: number; width: number; height: number };
}

/** Precision damping floor for slow micro-movements in mobile relative trackpad mode. */
export const MOBILE_TRACKPAD_MIN_GAIN = 0.85;
/** Maximum velocity-adaptive acceleration multiplier for fast cross-screen flicks. */
export const MOBILE_TRACKPAD_MAX_GAIN = 2.35;
/** Reference finger speed (dp/event) at which acceleration reaches mid-range glide. */
export const MOBILE_TRACKPAD_ACCEL_KNEE_PX = 10;
/** Minimum adjustable user trackpad sensitivity multiplier. */
export const MOBILE_TRACKPAD_SENSITIVITY_MIN = 0.4;
/** Maximum adjustable user trackpad sensitivity multiplier. */
export const MOBILE_TRACKPAD_SENSITIVITY_MAX = 2.5;
/** Default user trackpad sensitivity multiplier (1.0x standard). */
export const MOBILE_TRACKPAD_SENSITIVITY_DEFAULT = 1.0;

/** Clamps a user-configured trackpad sensitivity multiplier into `[0.4, 2.5]`. */
export function clampMobileTrackpadSensitivity(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return MOBILE_TRACKPAD_SENSITIVITY_DEFAULT;
  return Math.round(Math.max(MOBILE_TRACKPAD_SENSITIVITY_MIN, Math.min(MOBILE_TRACKPAD_SENSITIVITY_MAX, n)) * 100) / 100;
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

/**
 * Resolves canonical display dimensions from a mobile portal frame payload, preferring
 * `logicalWidth × logicalHeight` when available so aspect ratio stays invariant across ABR/Retina changes.
 */
export function resolveMobileFrameContentDims(
  frame?: { width?: number; height?: number; logicalWidth?: number; logicalHeight?: number } | null,
): { width?: number; height?: number } {
  if (!frame) return {};
  if (
    typeof frame.logicalWidth === "number" &&
    Number.isFinite(frame.logicalWidth) &&
    frame.logicalWidth > 0 &&
    typeof frame.logicalHeight === "number" &&
    Number.isFinite(frame.logicalHeight) &&
    frame.logicalHeight > 0
  ) {
    return { width: Math.round(frame.logicalWidth), height: Math.round(frame.logicalHeight) };
  }
  if (
    typeof frame.width === "number" &&
    Number.isFinite(frame.width) &&
    frame.width > 0 &&
    typeof frame.height === "number" &&
    Number.isFinite(frame.height) &&
    frame.height > 0
  ) {
    return { width: Math.round(frame.width), height: Math.round(frame.height) };
  }
  return {};
}

export function computeMobileContainedBox(
  boxW: number,
  boxH: number,
  imgW?: number,
  imgH?: number,
): { drawX: number; drawY: number; drawW: number; drawH: number } {
  if (boxW <= 0 || boxH <= 0) return { drawX: 0, drawY: 0, drawW: 1, drawH: 1 };
  let drawX = 0;
  let drawY = 0;
  let drawW = boxW;
  let drawH = boxH;
  if (imgW && imgH && imgW > 0 && imgH > 0) {
    const imgAspect = imgW / imgH;
    const boxAspect = boxW / boxH;
    if (boxAspect > imgAspect) {
      drawH = boxH;
      drawW = boxH * imgAspect;
      drawX = (boxW - drawW) / 2;
    } else {
      drawW = boxW;
      drawH = boxW / imgAspect;
      drawY = (boxH - drawH) / 2;
    }
  }
  return { drawX, drawY, drawW: Math.max(1, drawW), drawH: Math.max(1, drawH) };
}

export function projectMobileNormalizedPoint(opts: {
  nx: number;
  ny: number;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
}): { x: number; y: number } {
  const { nx, ny, boxW, boxH, imgW, imgH, zoom, panOffsetX, panOffsetY } = opts;
  const box = computeMobileContainedBox(boxW, boxH, imgW, imgH);
  const rawX = boxW / 2 + panOffsetX + (box.drawX + nx * box.drawW - boxW / 2) * zoom;
  const rawY = boxH / 2 + panOffsetY + (box.drawY + ny * box.drawH - boxH / 2) * zoom;
  return {
    x: normalizeZero(Math.min(boxW, Math.max(0, rawX))),
    y: normalizeZero(Math.min(boxH, Math.max(0, rawY))),
  };
}

export function mapMobileContainedTap(opts: {
  locationX: number;
  locationY: number;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { nx: number; ny: number; inside: boolean } {
  const { locationX, locationY, boxW, boxH, imgW, imgH, zoom = 1, panX = 0, panY = 0 } = opts;
  const { drawX, drawY, drawW, drawH } = computeMobileContainedBox(boxW, boxH, imgW, imgH);
  const z = Math.max(1, Number.isFinite(zoom) ? zoom : 1);
  const px = Number.isFinite(panX) ? panX : 0;
  const py = Number.isFinite(panY) ? panY : 0;
  const ux = (locationX - boxW / 2 - px) / z + boxW / 2;
  const uy = (locationY - boxH / 2 - py) / z + boxH / 2;
  const rawNx = (ux - drawX) / drawW;
  const rawNy = (uy - drawY) / drawH;
  const inside =
    Number.isFinite(rawNx) &&
    Number.isFinite(rawNy) &&
    rawNx >= -0.01 &&
    rawNx <= 1.01 &&
    rawNy >= -0.01 &&
    rawNy <= 1.01;
  return {
    nx: Number.isFinite(rawNx) ? normalizeZero(Math.min(1, Math.max(0, rawNx))) : 0.5,
    ny: Number.isFinite(rawNy) ? normalizeZero(Math.min(1, Math.max(0, rawNy))) : 0.5,
    inside,
  };
}

/**
 * Full physical-container touch -> normalized remote screen coordinate transform composing:
 * 1. Optional 90deg clockwise landscape stage rotation (`rotateDeg === 90`),
 * 2. Pinch-zoom & viewport pan (`zoom`, `panX`, `panY`), and
 * 3. `object-fit: contain` letterboxing (`imgW × imgH` inside logical stage).
 */
export function mapMobileStageTouchToNormalized(opts: {
  x: number;
  y: number;
  containerW: number;
  containerH: number;
  rotateDeg: 0 | 90;
  imgW?: number;
  imgH?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { nx: number; ny: number; logicalX: number; logicalY: number; inside: boolean } {
  const safeW = Math.max(1, Number.isFinite(opts.containerW) ? opts.containerW : 1);
  const safeH = Math.max(1, Number.isFinite(opts.containerH) ? opts.containerH : 1);
  const rotated = opts.rotateDeg === 90;
  const logicalW = rotated ? safeH : safeW;
  const logicalH = rotated ? safeW : safeH;
  const logicalX = rotated ? opts.y : opts.x;
  const logicalY = rotated ? safeW - opts.x : opts.y;
  const mapped = mapMobileContainedTap({
    locationX: logicalX,
    locationY: logicalY,
    boxW: logicalW,
    boxH: logicalH,
    imgW: opts.imgW,
    imgH: opts.imgH,
    zoom: opts.zoom,
    panX: opts.panX,
    panY: opts.panY,
  });
  return {
    nx: mapped.nx,
    ny: mapped.ny,
    logicalX: normalizeZero(logicalX),
    logicalY: normalizeZero(logicalY),
    inside: mapped.inside,
  };
}

/** Exact inverse of `mapMobileStageTouchToNormalized` projecting `(nx, ny)` into physical container coords. */
export function projectMobileNormalizedToStage(opts: {
  nx: number;
  ny: number;
  containerW: number;
  containerH: number;
  rotateDeg: 0 | 90;
  imgW?: number;
  imgH?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { x: number; y: number; logicalX: number; logicalY: number } {
  const safeW = Math.max(1, Number.isFinite(opts.containerW) ? opts.containerW : 1);
  const safeH = Math.max(1, Number.isFinite(opts.containerH) ? opts.containerH : 1);
  const rotated = opts.rotateDeg === 90;
  const logicalW = rotated ? safeH : safeW;
  const logicalH = rotated ? safeW : safeH;
  const z = Math.max(1, Number.isFinite(opts.zoom ?? 1) ? (opts.zoom ?? 1) : 1);
  const px = Number.isFinite(opts.panX ?? 0) ? (opts.panX ?? 0) : 0;
  const py = Number.isFinite(opts.panY ?? 0) ? (opts.panY ?? 0) : 0;
  const box = computeMobileContainedBox(logicalW, logicalH, opts.imgW, opts.imgH);
  const logicalX = logicalW / 2 + px + (box.drawX + opts.nx * box.drawW - logicalW / 2) * z;
  const logicalY = logicalH / 2 + py + (box.drawY + opts.ny * box.drawH - logicalH / 2) * z;
  const x = rotated ? safeW - logicalY : logicalX;
  const y = rotated ? logicalX : logicalY;
  return {
    x: normalizeZero(x),
    y: normalizeZero(y),
    logicalX: normalizeZero(logicalX),
    logicalY: normalizeZero(logicalY),
  };
}

/**
 * Smooth, strictly monotonic, discontinuity-free velocity-adaptive acceleration curve for
 * mobile relative trackpad mode: dampens micro-jitter on slow targeting and smoothly accelerates
 * across fast thumb sweeps.
 */
export function computeMobileTrackpadGain(speedPx: number, dtMs?: number): number {
  const safeSpeed = Number.isFinite(speedPx) && speedPx > 0 ? speedPx : 0;
  // Normalize optional frame interval against 16.67ms (60Hz) when caller provides real `dtMs`.
  const effectiveSpeed =
    typeof dtMs === "number" && Number.isFinite(dtMs) && dtMs >= 4 && dtMs <= 120
      ? safeSpeed * (16.67 / dtMs)
      : safeSpeed;
  const t = effectiveSpeed / (effectiveSpeed + MOBILE_TRACKPAD_ACCEL_KNEE_PX);
  return MOBILE_TRACKPAD_MIN_GAIN + (MOBILE_TRACKPAD_MAX_GAIN - MOBILE_TRACKPAD_MIN_GAIN) * (t * t * (3 - 2 * t));
}

export function stepMobileTrackpadCursor(
  cur: { nx: number; ny: number },
  dx: number,
  dy: number,
  boxW: number,
  boxH: number,
  zoom = 1,
  dtMs?: number,
  sensitivity = MOBILE_TRACKPAD_SENSITIVITY_DEFAULT,
): { nx: number; ny: number } {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  const speed = Math.hypot(safeDx, safeDy);
  if (speed === 0) {
    return {
      nx: normalizeZero(Math.min(1, Math.max(0, Number.isFinite(cur.nx) ? cur.nx : 0.5))),
      ny: normalizeZero(Math.min(1, Math.max(0, Number.isFinite(cur.ny) ? cur.ny : 0.5))),
    };
  }
  const gain = computeMobileTrackpadGain(speed, dtMs) * clampMobileTrackpadSensitivity(sensitivity);
  const z = Math.max(1, Number.isFinite(zoom) ? zoom : 1);
  const denomX = Math.max(180, (Number.isFinite(boxW) ? boxW : 320) * z);
  const denomY = Math.max(140, (Number.isFinite(boxH) ? boxH : 240) * z);
  const baseNx = Number.isFinite(cur.nx) ? cur.nx : 0.5;
  const baseNy = Number.isFinite(cur.ny) ? cur.ny : 0.5;
  return {
    nx: normalizeZero(Math.min(1, Math.max(0, baseNx + (safeDx * gain) / denomX))),
    ny: normalizeZero(Math.min(1, Math.max(0, baseNy + (safeDy * gain) / denomY))),
  };
}

export function computeMobileAiCursorProjection(opts: {
  cursor: BrowserCursorOverlay;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
  classifyOp: (rawOp?: string) => MobileCursorOpKind;
  sanitizeLabel: (rawLabel?: string) => string;
}): MobileAiCursorProjection {
  const { cursor, boxW, boxH, imgW, imgH, zoom, panOffsetX, panOffsetY, classifyOp, sanitizeLabel } = opts;
  const box = computeMobileContainedBox(boxW, boxH, imgW, imgH);
  const vw = Number.isFinite(cursor.viewportW) && cursor.viewportW > 0 ? cursor.viewportW : imgW || box.drawW;
  const vh = Number.isFinite(cursor.viewportH) && cursor.viewportH > 0 ? cursor.viewportH : imgH || box.drawH;
  const nx = Math.min(1, Math.max(0, cursor.x / Math.max(1, vw)));
  const ny = Math.min(1, Math.max(0, cursor.y / Math.max(1, vh)));
  const pt = projectMobileNormalizedPoint({ nx, ny, boxW, boxH, imgW, imgH, zoom, panOffsetX, panOffsetY });

  let fromPt: { x: number; y: number } | undefined;
  if (
    typeof cursor.fromX === "number" &&
    typeof cursor.fromY === "number" &&
    Number.isFinite(cursor.fromX) &&
    Number.isFinite(cursor.fromY)
  ) {
    const fnx = Math.min(1, Math.max(0, cursor.fromX / Math.max(1, vw)));
    const fny = Math.min(1, Math.max(0, cursor.fromY / Math.max(1, vh)));
    fromPt = projectMobileNormalizedPoint({ nx: fnx, ny: fny, boxW, boxH, imgW, imgH, zoom, panOffsetX, panOffsetY });
  }

  let targetBox: { left: number; top: number; width: number; height: number } | undefined;
  if (
    cursor.box &&
    Number.isFinite(cursor.box.x) &&
    Number.isFinite(cursor.box.y) &&
    Number.isFinite(cursor.box.width) &&
    Number.isFinite(cursor.box.height) &&
    cursor.box.width > 0 &&
    cursor.box.height > 0
  ) {
    const bx0 = Math.min(1, Math.max(0, cursor.box.x / Math.max(1, vw)));
    const by0 = Math.min(1, Math.max(0, cursor.box.y / Math.max(1, vh)));
    const bx1 = Math.min(1, Math.max(0, (cursor.box.x + cursor.box.width) / Math.max(1, vw)));
    const by1 = Math.min(1, Math.max(0, (cursor.box.y + cursor.box.height) / Math.max(1, vh)));
    const left = boxW / 2 + panOffsetX + (box.drawX + bx0 * box.drawW - boxW / 2) * zoom;
    const top = boxH / 2 + panOffsetY + (box.drawY + by0 * box.drawH - boxH / 2) * zoom;
    const right = boxW / 2 + panOffsetX + (box.drawX + bx1 * box.drawW - boxW / 2) * zoom;
    const bottom = boxH / 2 + panOffsetY + (box.drawY + by1 * box.drawH - boxH / 2) * zoom;
    targetBox = {
      left: Math.max(0, left),
      top: Math.max(0, top),
      width: Math.max(8, Math.min(boxW, right) - Math.max(0, left)),
      height: Math.max(8, Math.min(boxH, bottom) - Math.max(0, top)),
    };
  }

  return {
    x: pt.x,
    y: pt.y,
    nx,
    ny,
    ...(fromPt ? { fromX: fromPt.x, fromY: fromPt.y } : {}),
    opKind: classifyOp(cursor.op),
    label: sanitizeLabel(cursor.label),
    targetBox,
  };
}
