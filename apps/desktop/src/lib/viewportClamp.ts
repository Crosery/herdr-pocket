/**
 * Reusable viewport clamping helper for floating popovers, context menus,
 * and tooltips so coordinates never go negative or clip outside viewport bounds.
 */

export interface FloatingRectInput {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Minimum safe inset from every viewport edge in pixels (default 8px). */
  margin?: number;
}

export interface ClampedFloatingRect {
  left: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
  clampedX: boolean;
  clampedY: boolean;
}

export function clampFloatingRect(input: FloatingRectInput): ClampedFloatingRect {
  const margin = Number.isFinite(input.margin) && (input.margin as number) >= 0 ? (input.margin as number) : 8;
  const vw = Math.max(0, Number.isFinite(input.viewportWidth) ? input.viewportWidth : 0);
  const vh = Math.max(0, Number.isFinite(input.viewportHeight) ? input.viewportHeight : 0);
  const maxWidth = Math.max(0, vw - margin * 2);
  const maxHeight = Math.max(0, vh - margin * 2);

  const safeW = Math.min(Math.max(0, Number.isFinite(input.width) ? input.width : 0), maxWidth);
  const safeH = Math.min(Math.max(0, Number.isFinite(input.height) ? input.height : 0), maxHeight);

  const rawX = Number.isFinite(input.x) ? input.x : margin;
  const rawY = Number.isFinite(input.y) ? input.y : margin;

  const minLeft = margin;
  const maxLeft = Math.max(margin, vw - safeW - margin);
  const minTop = margin;
  const maxTop = Math.max(margin, vh - safeH - margin);

  const left = Math.max(minLeft, Math.min(rawX, maxLeft));
  const top = Math.max(minTop, Math.min(rawY, maxTop));

  return {
    left,
    top,
    maxWidth,
    maxHeight,
    clampedX: left !== rawX,
    clampedY: top !== rawY,
  };
}
