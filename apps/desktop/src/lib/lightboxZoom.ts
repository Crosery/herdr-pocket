/**
 * Pure zoom / pan / navigation math for `PocketLightbox` (no DOM access, unit-tested).
 *
 * Coordinates: `x` / `y` translate the image centre away from the stage centre, in CSS pixels.
 * `scale` is relative to the image's natural pixel size (1 = 原尺寸 / 100%).
 */

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

/** Zoom presets the +/- buttons and keys step through. */
export const ZOOM_STEPS = [0.05, 0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8] as const;

export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface ViewState {
  scale: number;
  x: number;
  y: number;
}

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/** Largest scale that shows the whole image inside `stage`, never enlarging small images past 100%. */
export function fitScale(natural: Size, stage: Size): number {
  if (natural.w <= 0 || natural.h <= 0 || stage.w <= 0 || stage.h <= 0) return 1;
  return clampZoom(Math.min(1, stage.w / natural.w, stage.h / natural.h));
}

/** Next preset above (`1`) or below (`-1`) the current scale. */
export function stepZoom(current: number, dir: 1 | -1): number {
  const cur = clampZoom(current);
  if (dir > 0) {
    const next = ZOOM_STEPS.find((s) => s > cur + 0.001);
    return next ?? MAX_ZOOM;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const s = ZOOM_STEPS[i];
    if (s !== undefined && s < cur - 0.001) return s;
  }
  return MIN_ZOOM;
}

/**
 * Smooth wheel / trackpad zoom. `pinch` is a trackpad pinch (WebKit / Chromium report it as a
 * wheel event with `ctrlKey`), whose deltas are much smaller than a mouse wheel's.
 */
export function wheelZoom(current: number, deltaY: number, pinch: boolean, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const k = pinch ? 0.01 : 0.0022;
  const delta = Math.max(-120, Math.min(120, px));
  return clampZoom(current * Math.exp(-delta * k));
}

/** Keeps the image point under `anchor` (relative to the stage centre) fixed while the scale changes. */
export function zoomAround(view: ViewState, nextScale: number, anchor: Point): ViewState {
  const scale = clampZoom(nextScale);
  const ratio = scale / (view.scale || 1);
  return {
    scale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}

/** Centres an axis that fits and keeps an overflowing axis from showing empty space past its edge. */
export function clampPan(view: ViewState, natural: Size, stage: Size): ViewState {
  const limitX = Math.max(0, (natural.w * view.scale - stage.w) / 2);
  const limitY = Math.max(0, (natural.h * view.scale - stage.h) / 2);
  return {
    scale: view.scale,
    x: limitX === 0 ? 0 : Math.min(limitX, Math.max(-limitX, view.x)),
    y: limitY === 0 ? 0 : Math.min(limitY, Math.max(-limitY, view.y)),
  };
}

/** True when the scaled image is larger than the stage, so dragging pans it. */
export function canPan(scale: number, natural: Size, stage: Size): boolean {
  return natural.w * scale > stage.w + 0.5 || natural.h * scale > stage.h + 0.5;
}

/** Double-click: from the fitted view go to 100% (or 2x when 100% already fits), otherwise back to fit. */
export function toggleZoomTarget(current: number, fit: number): number {
  if (Math.abs(current - fit) < 0.01) {
    return fit >= 0.999 ? clampZoom(2) : 1;
  }
  return fit;
}

export function formatZoomPercent(scale: number): string {
  return `${Math.round(clampZoom(scale) * 100)}%`;
}

export function wrapIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

export type LightboxKeyAction = "close" | "prev" | "next" | "zoomIn" | "zoomOut" | "fit" | "actual";

/** Keyboard shortcuts: Esc, ←/→, +/-, 0 (fit) and 1 (100%). Modifier chords are left to the app. */
export function lightboxKeyAction(
  key: string,
  mods: { meta?: boolean; ctrl?: boolean; alt?: boolean } = {},
): LightboxKeyAction | null {
  if (key === "Escape") return "close";
  if (mods.alt) return null;
  const zoomChord = Boolean(mods.meta || mods.ctrl);
  switch (key) {
    case "ArrowLeft":
      return zoomChord ? null : "prev";
    case "ArrowRight":
      return zoomChord ? null : "next";
    case "+":
    case "=":
      return "zoomIn";
    case "-":
    case "_":
      return "zoomOut";
    case "0":
      return "fit";
    case "1":
      return zoomChord ? null : "actual";
    default:
      return null;
  }
}

/** Header metadata: `736 KB · 2880 × 1800 · 2 / 5` (empty parts dropped). */
export function lightboxMeta(parts: { size?: string; natural?: Size | null; index?: number; count?: number }): string {
  const out: string[] = [];
  if (parts.size) out.push(parts.size);
  if (parts.natural && parts.natural.w > 0 && parts.natural.h > 0) {
    out.push(`${parts.natural.w} × ${parts.natural.h}`);
  }
  if (parts.count && parts.count > 1 && parts.index !== undefined) {
    out.push(`${wrapIndex(parts.index, parts.count) + 1} / ${parts.count}`);
  }
  return out.join(" · ");
}
