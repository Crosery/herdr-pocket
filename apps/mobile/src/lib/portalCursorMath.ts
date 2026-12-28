/**
 * Pure React-Native-free coordinate projection and virtual cursor math shared by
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
    x: Math.min(boxW, Math.max(0, rawX)),
    y: Math.min(boxH, Math.max(0, rawY)),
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
  const z = Math.max(1, zoom);
  const ux = (locationX - boxW / 2 - panX) / z + boxW / 2;
  const uy = (locationY - boxH / 2 - panY) / z + boxH / 2;
  const rawNx = (ux - drawX) / drawW;
  const rawNy = (uy - drawY) / drawH;
  const inside = rawNx >= -0.01 && rawNx <= 1.01 && rawNy >= -0.01 && rawNy <= 1.01;
  return {
    nx: Math.min(1, Math.max(0, rawNx)),
    ny: Math.min(1, Math.max(0, rawNy)),
    inside,
  };
}

export function stepMobileTrackpadCursor(
  cur: { nx: number; ny: number },
  dx: number,
  dy: number,
  boxW: number,
  boxH: number,
  zoom = 1,
): { nx: number; ny: number } {
  const speed = Math.hypot(dx, dy);
  const gain = speed > 14 ? 1.85 : speed > 5 ? 1.35 : 1.05;
  const z = Math.max(1, zoom);
  return {
    nx: Math.min(1, Math.max(0, cur.nx + (dx * gain) / Math.max(180, boxW * z))),
    ny: Math.min(1, Math.max(0, cur.ny + (dy * gain) / Math.max(140, boxH * z))),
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
