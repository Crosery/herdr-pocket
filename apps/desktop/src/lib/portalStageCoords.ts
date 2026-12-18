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

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function safeFinite(n: number, fallback = 0): number {
  if (!Number.isFinite(n)) return fallback;
  return normalizeZero(n);
}

function safePositive(n: number, fallback = 1): number {
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

/**
 * Computes the rendered image rectangle inside `(stageWidth x stageHeight)` using
 * `object-fit: contain`, scaled around stage center by `zoom` (supporting zoom-out `< 1`
 * cleanly without clamping to `>= 1`) and shifted by `(panX, panY)`.
 */
export function computePortalFrameRect(m: StageFrameMetrics): ContainedFrameRect {
  const sw = safePositive(m.stageWidth, 1);
  const sh = safePositive(m.stageHeight, 1);
  const cw = safePositive(m.contentWidth, sw);
  const ch = safePositive(m.contentHeight, sh);
  const zoom = safePositive(m.zoom as number, 1);
  const panX = safeFinite(m.panX as number, 0);
  const panY = safeFinite(m.panY as number, 0);

  const contentAspect = safePositive(cw / ch, 1);
  const stageAspect = safePositive(sw / sh, 1);

  let baseW = sw;
  let baseH = sh;
  let baseLeft = 0;
  let baseTop = 0;

  if (stageAspect > contentAspect) {
    baseH = sh;
    baseW = safePositive(sh * contentAspect, sw);
    baseLeft = (sw - baseW) / 2;
  } else {
    baseW = sw;
    baseH = safePositive(sw / contentAspect, sh);
    baseTop = (sh - baseH) / 2;
  }

  const left = safeFinite(sw / 2 + panX + (baseLeft - sw / 2) * zoom, 0);
  const top = safeFinite(sh / 2 + panY + (baseTop - sh / 2) * zoom, 0);
  const width = safePositive(baseW * zoom, 1);
  const height = safePositive(baseH * zoom, 1);
  const scaleX = safePositive(width / cw, 1e-9);
  const scaleY = safePositive(height / ch, 1e-9);

  return {
    left,
    top,
    width,
    height,
    scaleX,
    scaleY,
  };
}

/**
 * Computes the rendered image rectangle inside `(stageW x stageH)` for CSS
 * `object-fit: cover; object-position: top center` (used by Hub preview cards).
 */
export function computeCoverFrameRect(
  stageW: number,
  stageH: number,
  contentW: number,
  contentH: number,
): ContainedFrameRect {
  const sw = safePositive(stageW, 1);
  const sh = safePositive(stageH, 1);
  const cw = safePositive(contentW, sw);
  const ch = safePositive(contentH, sh);
  const scale = safePositive(Math.max(sw / cw, sh / ch), 1e-9);
  const width = safePositive(cw * scale, 1);
  const height = safePositive(ch * scale, 1);
  const left = safeFinite((sw - width) / 2, 0);
  const top = 0;

  return {
    left,
    top,
    width,
    height,
    scaleX: scale,
    scaleY: scale,
  };
}

/** Projects a guest viewport point `(guestX, guestY)` into stage CSS coordinates. */
export function guestPointToStagePoint(
  guestX: number,
  guestY: number,
  m: StageFrameMetrics,
): { x: number; y: number } {
  const frame = computePortalFrameRect(m);
  const gx = safeFinite(guestX, 0);
  const gy = safeFinite(guestY, 0);
  return {
    x: safeFinite(frame.left + gx * frame.scaleX, frame.left),
    y: safeFinite(frame.top + gy * frame.scaleY, frame.top),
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
  const sw = safePositive(m.stageWidth, 1);
  const sh = safePositive(m.stageHeight, 1);
  const cw = safePositive(m.contentWidth, sw);
  const ch = safePositive(m.contentHeight, sh);
  const rawX = Number.isFinite(stageX) ? (stageX - frame.left) / Math.max(1e-9, frame.scaleX) : Number.NaN;
  const rawY = Number.isFinite(stageY) ? (stageY - frame.top) / Math.max(1e-9, frame.scaleY) : Number.NaN;
  const inside = Number.isFinite(rawX) && Number.isFinite(rawY) && rawX >= 0 && rawX <= cw && rawY >= 0 && rawY <= ch;
  return {
    x: Number.isFinite(rawX) ? normalizeZero(Math.min(cw, Math.max(0, rawX))) : 0,
    y: Number.isFinite(rawY) ? normalizeZero(Math.min(ch, Math.max(0, rawY))) : 0,
    inside,
  };
}

/** Projects a guest viewport rectangle into stage CSS coordinates. */
export function guestRectToStageRect(
  rect: { x: number; y: number; width: number; height: number },
  m: StageFrameMetrics,
): { x: number; y: number; width: number; height: number } {
  const frame = computePortalFrameRect(m);
  const rx = safeFinite(rect.x, 0);
  const ry = safeFinite(rect.y, 0);
  const rw = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 0;
  const rh = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 0;
  return {
    x: safeFinite(frame.left + rx * frame.scaleX, frame.left),
    y: safeFinite(frame.top + ry * frame.scaleY, frame.top),
    width: Math.max(0, safeFinite(rw * frame.scaleX, 0)),
    height: Math.max(0, safeFinite(rh * frame.scaleY, 0)),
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
/**
 * Resolves canonical layout dimensions for a portal frame so `computePortalFrameRect`
 * remains strictly invariant across `maxWidth`/ABR/`displayScale` transitions (e.g.
 * small-window PiP `960` vs expanded Tab `1440` vs enlarged Modal `1600`/`2240`).
 */
export function resolvePortalFrameLayoutDims(
  frame?: {
    width?: number;
    height?: number;
    logicalWidth?: number;
    logicalHeight?: number;
    displayScale?: number;
  } | null,
  fallback?: { width?: number; height?: number } | null,
): { width: number; height: number } {
  const lw = frame?.logicalWidth;
  const lh = frame?.logicalHeight;
  if (typeof lw === "number" && Number.isFinite(lw) && lw > 0 && typeof lh === "number" && Number.isFinite(lh) && lh > 0) {
    return { width: Math.round(lw), height: Math.round(lh) };
  }
  const fw = frame?.width;
  const fh = frame?.height;
  if (typeof fw === "number" && Number.isFinite(fw) && fw > 0 && typeof fh === "number" && Number.isFinite(fh) && fh > 0) {
    return { width: Math.round(fw), height: Math.round(fh) };
  }
  const bw = fallback?.width;
  const bh = fallback?.height;
  return {
    width: typeof bw === "number" && Number.isFinite(bw) && bw > 0 ? Math.round(bw) : 1280,
    height: typeof bh === "number" && Number.isFinite(bh) && bh > 0 ? Math.round(bh) : 820,
  };
}

export function shouldShowPortalOverlayCursor(input: PortalOverlayCursorInput): boolean {
  if (!input.hasLiveFrame) return false;
  if (input.controlMode === "view") return false;
  if (input.hasExternalGhostPointer) return false;
  if (input.controlMode === "trackpad") return true;
  if (!input.showRemoteCursor) return input.hovering;
  return input.agentCursorActive && !input.hovering;
}
