/**
 * Pure bidirectional coordinate transforms and overlay-cursor visibility policy
 * shared between `PortalRemoteStage` and `AiBrowserTabPane`.
 *
 * Zero React or DOM globals required at import time so Node unit tests import
 * this module directly.
 */

export interface StageFrameMetrics {
  stageWidth: number;
  stageHeight: number;
  contentWidth: number;
  contentHeight: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}

export interface ContainedFrameRect {
  left: number;
  top: number;
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
}

export interface PortalOverlayCursorInput {
  hasLiveFrame: boolean;
  controlMode: "view" | "pointer" | "trackpad";
  showRemoteCursor: boolean;
  hovering: boolean;
  agentCursorActive: boolean;
  hasExternalGhostPointer: boolean;
}

/**
 * Computes the rendered image rectangle inside `(stageWidth x stageHeight)` using
 * `object-fit: contain`, scaled around stage center by `zoom` (supporting zoom-out `< 1`
 * cleanly without clamping to `>= 1`) and shifted by `(panX, panY)`.
 */
export function computePortalFrameRect(m: StageFrameMetrics): ContainedFrameRect {
  const sw = Number.isFinite(m.stageWidth) && m.stageWidth > 0 ? m.stageWidth : 1;
  const sh = Number.isFinite(m.stageHeight) && m.stageHeight > 0 ? m.stageHeight : 1;
  const cw = Number.isFinite(m.contentWidth) && m.contentWidth > 0 ? m.contentWidth : sw;
  const ch = Number.isFinite(m.contentHeight) && m.contentHeight > 0 ? m.contentHeight : sh;
  const zoom = Number.isFinite(m.zoom) && (m.zoom as number) > 0 ? (m.zoom as number) : 1;
  const panX = Number.isFinite(m.panX) ? (m.panX as number) : 0;
  const panY = Number.isFinite(m.panY) ? (m.panY as number) : 0;

  const contentAspect = cw / ch;
  const stageAspect = sw / sh;

  let baseW = sw;
  let baseH = sh;
  let baseLeft = 0;
  let baseTop = 0;

  if (stageAspect > contentAspect) {
    baseH = sh;
    baseW = sh * contentAspect;
    baseLeft = (sw - baseW) / 2;
  } else {
    baseW = sw;
    baseH = sw / contentAspect;
    baseTop = (sh - baseH) / 2;
  }

  const left = sw / 2 + panX + (baseLeft - sw / 2) * zoom;
  const top = sh / 2 + panY + (baseTop - sh / 2) * zoom;
  const width = baseW * zoom;
  const height = baseH * zoom;

  return {
    left,
    top,
    width,
    height,
    scaleX: width / cw,
    scaleY: height / ch,
  };
}

/** Projects a guest viewport point `(guestX, guestY)` into stage CSS coordinates. */
export function guestPointToStagePoint(
  guestX: number,
  guestY: number,
  m: StageFrameMetrics,
): { x: number; y: number } {
  const frame = computePortalFrameRect(m);
  return {
    x: frame.left + guestX * frame.scaleX,
    y: frame.top + guestY * frame.scaleY,
  };
}

/**
 * Inverse-projects a stage CSS coordinate `(stageX, stageY)` into guest viewport
 * coordinates. Marks `inside: false` for clicks falling in letterbox/pillarbox margins.
 */
export function stagePointToGuestPoint(
  stageX: number,
  stageY: number,
  m: StageFrameMetrics,
): { x: number; y: number; inside: boolean } {
  const frame = computePortalFrameRect(m);
  const cw = Number.isFinite(m.contentWidth) && m.contentWidth > 0 ? m.contentWidth : 1;
  const ch = Number.isFinite(m.contentHeight) && m.contentHeight > 0 ? m.contentHeight : 1;
  const rawX = (stageX - frame.left) / Math.max(1e-9, frame.scaleX);
  const rawY = (stageY - frame.top) / Math.max(1e-9, frame.scaleY);
  const inside = rawX >= 0 && rawX <= cw && rawY >= 0 && rawY <= ch;
  return {
    x: Math.min(cw, Math.max(0, rawX)),
    y: Math.min(ch, Math.max(0, rawY)),
    inside,
  };
}

/** Projects a guest viewport rectangle into stage CSS coordinates. */
export function guestRectToStageRect(
  rect: { x: number; y: number; width: number; height: number },
  m: StageFrameMetrics,
): { x: number; y: number; width: number; height: number } {
  const frame = computePortalFrameRect(m);
  return {
    x: frame.left + rect.x * frame.scaleX,
    y: frame.top + rect.y * frame.scaleY,
    width: rect.width * frame.scaleX,
    height: rect.height * frame.scaleY,
  };
}

/**
 * Deterministic cursor visibility policy for `PortalRemoteStage`:
 * - Never shows an overlay cursor when there is no live frame or in `"view"` mode.
 * - Never shows `.portal-remote-cursor` when an external `.aib-ghost-pointer` is active
 *   (prevents overlapping double cursors).
 * - In `"pointer"` mode with `showRemoteCursor === true`: ONLY paints the overlay cursor
 *   when `agentCursorActive && !hovering` — NEVER paints a stuck idle fake cursor on
 *   mouseleave when no agent cursor is active.
 * - In `"pointer"` mode with `showRemoteCursor === false`: paints the local virtual
 *   cursor only while `hovering === true`.
 * - In `"trackpad"` mode with a live frame (and no external ghost pointer): always visible.
 */
export function shouldShowPortalOverlayCursor(input: PortalOverlayCursorInput): boolean {
  if (!input.hasLiveFrame) return false;
  if (input.controlMode === "view") return false;
  if (input.hasExternalGhostPointer) return false;
  if (input.controlMode === "trackpad") return true;
  if (!input.showRemoteCursor) return input.hovering;
  return input.agentCursorActive && !input.hovering;
}
