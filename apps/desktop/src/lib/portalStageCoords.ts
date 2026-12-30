/**
 * Pure bidirectional coordinate transforms, rendered content rect resolution,
 * relative pointer-lock math, and overlay-cursor visibility policy shared across
 * `PortalRemoteStage`, `PortalViewerModal`, `PortalTabPane`, and `AiBrowserTabPane`.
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

export interface StageSurfaceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Max fractional aspect-ratio discrepancy tolerated before decoded pixels override stale logical metadata. */
export const PORTAL_ASPECT_MISMATCH_TOLERANCE = 0.025;

/** Upper bound for normalized pointer-move deadzone so 4K/ultrawide sub-pixel movement is never dropped. */
export const PORTAL_POINTER_MOVE_MAX_DEADZONE = 0.0004;

/** Minimum interactive stage pinch/wheel zoom (1.0 = exact fit-to-stage). */
export const PORTAL_STAGE_MIN_ZOOM = 1;
/** Maximum interactive stage pinch/wheel zoom (4.0x). */
export const PORTAL_STAGE_MAX_ZOOM = 4;
/** Snap band around 1.0x so pinching back to fit settles cleanly at exact 1.0. */
const PORTAL_ZOOM_UNIT_SNAP_EPSILON = 0.015;
/** Trackpad pinch sensitivity converting continuous pixel deltaY into exponential zoom factor. */
const PORTAL_TRACKPAD_PINCH_EXP_GAIN = 0.01;
/** Discrete mouse-wheel zoom ratio per Ctrl/Meta+Wheel notch. */
const PORTAL_WHEEL_STEP_FACTOR = 1.15;
/** Threshold distinguishing smooth trackpad pinch events (small fractional deltaY) from notched wheel ticks. */
const PORTAL_TRACKPAD_PINCH_MAX_ABS_DELTA = 40;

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

/** Extracts true pixel dimensions from a decoded `ImageBitmap`, `HTMLImageElement`, or `VideoFrame`. */
export function extractDrawableSourceDims(
  src: {
    displayWidth?: number;
    displayHeight?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    width?: number;
    height?: number;
  } | null | undefined,
): { width: number; height: number } | null {
  if (!src) return null;
  if (typeof src.displayWidth === "number" && src.displayWidth > 0 && typeof src.displayHeight === "number" && src.displayHeight > 0) {
    return { width: Math.round(src.displayWidth), height: Math.round(src.displayHeight) };
  }
  if (typeof src.naturalWidth === "number" && src.naturalWidth > 0 && typeof src.naturalHeight === "number" && src.naturalHeight > 0) {
    return { width: Math.round(src.naturalWidth), height: Math.round(src.naturalHeight) };
  }
  if (typeof src.width === "number" && src.width > 0 && typeof src.height === "number" && src.height > 0) {
    return { width: Math.round(src.width), height: Math.round(src.height) };
  }
  return null;
}

/**
 * Reconciles frame metadata dimensions with the actual decoded bitmap/video dimensions.
 * Keeps canonical `logicalWidth × logicalHeight` whenever its aspect ratio matches the decoded
 * pixels (preserving PiP/Tab/Modal invariance), and immediately falls back to the decoded pixel
 * dimensions if stale metadata disagrees on aspect ratio (e.g. during dynamic display switches).
 */
export function resolveRenderedContentDims(opts: {
  frame?: {
    width?: number;
    height?: number;
    logicalWidth?: number;
    logicalHeight?: number;
    displayScale?: number;
  } | null;
  decoded?: { width: number; height: number } | null;
  fallback?: { width?: number; height?: number } | null;
}): { width: number; height: number } {
  const decoded = opts.decoded;
  const hasDecoded = Boolean(
    decoded &&
      Number.isFinite(decoded.width) &&
      Number.isFinite(decoded.height) &&
      decoded.width > 0 &&
      decoded.height > 0,
  );
  const logical = resolvePortalFrameLayoutDims(opts.frame, opts.fallback);
  if (!hasDecoded) return logical;

  const hasExplicitMeta = Boolean(
    (opts.frame?.logicalWidth && opts.frame?.logicalHeight) || (opts.frame?.width && opts.frame?.height),
  );
  if (!hasExplicitMeta) {
    return { width: Math.round(decoded!.width), height: Math.round(decoded!.height) };
  }
  const metaAspect = logical.width / Math.max(1, logical.height);
  const decodedAspect = decoded!.width / Math.max(1, decoded!.height);
  const relDiff = Math.abs(metaAspect - decodedAspect) / Math.max(metaAspect, decodedAspect);
  if (relDiff > PORTAL_ASPECT_MISMATCH_TOLERANCE) {
    return { width: Math.round(decoded!.width), height: Math.round(decoded!.height) };
  }
  return logical;
}

/**
 * Resolves the exact rendered CSS content rect of the portal stage surface, preferring `<canvas>`'s
 * live bounding rect or stripping CSS borders (`clientLeft`/`clientTop`) from `.portal-stage` so
 * pointer coordinates match the exact painted canvas area without border-box offset drift.
 */
export function resolveStagePointerMetrics(
  stageRect: {
    left: number;
    top: number;
    width: number;
    height: number;
    clientLeft?: number;
    clientTop?: number;
    clientWidth?: number;
    clientHeight?: number;
  },
  canvasRect?: StageSurfaceRect | null,
): StageSurfaceRect {
  if (
    canvasRect &&
    Number.isFinite(canvasRect.left) &&
    Number.isFinite(canvasRect.top) &&
    Number.isFinite(canvasRect.width) &&
    Number.isFinite(canvasRect.height) &&
    canvasRect.width > 0 &&
    canvasRect.height > 0
  ) {
    return {
      left: safeFinite(canvasRect.left, 0),
      top: safeFinite(canvasRect.top, 0),
      width: safePositive(canvasRect.width, 1),
      height: safePositive(canvasRect.height, 1),
    };
  }
  const borderL = safeFinite(stageRect.clientLeft ?? 0, 0);
  const borderT = safeFinite(stageRect.clientTop ?? 0, 0);
  const rawW = safePositive(stageRect.width, 1);
  const rawH = safePositive(stageRect.height, 1);
  const innerW =
    typeof stageRect.clientWidth === "number" && Number.isFinite(stageRect.clientWidth) && stageRect.clientWidth > 0
      ? stageRect.clientWidth
      : Math.max(1, rawW - borderL * 2);
  const innerH =
    typeof stageRect.clientHeight === "number" && Number.isFinite(stageRect.clientHeight) && stageRect.clientHeight > 0
      ? stageRect.clientHeight
      : Math.max(1, rawH - borderT * 2);
  return {
    left: safeFinite(stageRect.left + borderL, 0),
    top: safeFinite(stageRect.top + borderT, 0),
    width: safePositive(innerW, 1),
    height: safePositive(innerH, 1),
  };
}

/**
 * Maps client pointer coordinates `(clientX, clientY)` against the exact rendered surface rect
 * and `object-fit: contain` content rect (including letterbox offsets, zoom, and pan).
 */
export function mapStageClientPointToPortal(opts: {
  clientX: number;
  clientY: number;
  surfaceRect: StageSurfaceRect;
  contentWidth: number;
  contentHeight: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { nx: number; ny: number; guestX: number; guestY: number; inside: boolean; frameRect: ContainedFrameRect } {
  const cw = safePositive(opts.contentWidth, 1);
  const ch = safePositive(opts.contentHeight, 1);
  const metrics: StageFrameMetrics = {
    stageWidth: safePositive(opts.surfaceRect.width, 1),
    stageHeight: safePositive(opts.surfaceRect.height, 1),
    contentWidth: cw,
    contentHeight: ch,
    zoom: opts.zoom,
    panX: opts.panX,
    panY: opts.panY,
  };
  const frameRect = computePortalFrameRect(metrics);
  const mapped = stagePointToGuestPoint(opts.clientX - opts.surfaceRect.left, opts.clientY - opts.surfaceRect.top, metrics);
  return {
    nx: normalizeZero(Math.min(1, Math.max(0, mapped.x / cw))),
    ny: normalizeZero(Math.min(1, Math.max(0, mapped.y / ch))),
    guestX: mapped.x,
    guestY: mapped.y,
    inside: mapped.inside,
    frameRect,
  };
}

/** Resolution-aware sub-pixel deadzone so 4K/ultrawide micro-movements are never discarded. */
export function computePointerMoveDeadzone(contentWidth: number, contentHeight: number): number {
  const maxDim = Math.max(640, safePositive(contentWidth, 1280), safePositive(contentHeight, 800));
  return Math.min(PORTAL_POINTER_MOVE_MAX_DEADZONE, 0.35 / maxDim);
}

/**
 * Integrates relative Pointer Lock hardware deltas `(movementX, movementY)` into normalized `[0, 1]`
 * remote coordinates with gentle precision scaling and zero edge drift.
 */
export function stepRelativePointerLockCursor(
  cur: { nx: number; ny: number },
  movementX: number,
  movementY: number,
  frameWidth: number,
  frameHeight: number,
  sensitivity = 1,
): { nx: number; ny: number } {
  const dx = safeFinite(movementX, 0);
  const dy = safeFinite(movementY, 0);
  const fw = safePositive(frameWidth, 1);
  const fh = safePositive(frameHeight, 1);
  const sens = Math.max(0.25, Math.min(3, safePositive(sensitivity, 1)));
  return {
    nx: normalizeZero(Math.min(1, Math.max(0, safeFinite(cur.nx, 0.5) + (dx * sens) / fw))),
    ny: normalizeZero(Math.min(1, Math.max(0, safeFinite(cur.ny, 0.5) + (dy * sens) / fh))),
  };
}

/**
 * Resolves the local CSS cursor for `.portal-stage`:
 * - Keeps normal local cursor (`default`) over black letterbox gutters so the pointer never disappears.
 * - Eliminates double-cursor desync inside active OS desktop streams (`isOsDesktopStream`) by hiding
 *   the duplicate local arrow while the synced remote OS cursor (or virtual cursor) owns the stage.
 * - Preserves live CDP CSS cursors (`pointer`/`text`/`grab`) for remote browser streams.
 */
export function resolvePortalStageCursorStyle(opts: {
  controlMode: "view" | "pointer" | "trackpad";
  zoom: number;
  showRemoteCursor: boolean;
  remoteCursorStyle?: string;
  insideContent: boolean;
  pointerLocked: boolean;
  isOsDesktopStream: boolean;
  hasLiveFrame: boolean;
  hasExternalGhostPointer?: boolean;
}): string {
  if (opts.pointerLocked) return "none";
  if (opts.controlMode === "view") return opts.zoom > 1 ? "grab" : "default";
  if (opts.controlMode === "trackpad") return "grab";
  if (opts.hasLiveFrame && !opts.insideContent) return "default";
  if (!opts.showRemoteCursor) return "none";
  if (opts.isOsDesktopStream && opts.hasLiveFrame && !opts.hasExternalGhostPointer) return "none";
  return opts.remoteCursorStyle?.trim() || "default";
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

/**
 * Clamps `(panX, panY)` so the zoomed remote frame can NEVER be panned off-canvas into a black void.
 * Whenever the scaled dimension fits inside the stage (`scaledW <= stageW`), that axis snaps to `0`.
 */
export function clampPortalPan(
  pan: { x: number; y: number },
  m: Pick<StageFrameMetrics, "stageWidth" | "stageHeight" | "contentWidth" | "contentHeight" | "zoom">,
): { x: number; y: number } {
  const sw = safePositive(m.stageWidth, 1);
  const sh = safePositive(m.stageHeight, 1);
  const base = computePortalFrameRect({
    stageWidth: sw,
    stageHeight: sh,
    contentWidth: m.contentWidth,
    contentHeight: m.contentHeight,
    zoom: 1,
    panX: 0,
    panY: 0,
  });
  const zoom = safePositive(m.zoom as number, 1);
  const maxPanX = Math.max(0, (base.width * zoom - sw) / 2);
  const maxPanY = Math.max(0, (base.height * zoom - sh) / 2);
  const px = safeFinite(pan.x, 0);
  const py = safeFinite(pan.y, 0);
  return {
    x: normalizeZero(Math.max(-maxPanX, Math.min(maxPanX, px))),
    y: normalizeZero(Math.max(-maxPanY, Math.min(maxPanY, py))),
  };
}

/**
 * Computes the next stage zoom from a `wheel` event (supporting both continuous macOS trackpad
 * pinch-zoom with `ctrlKey: true` and discrete Ctrl/Meta+Wheel notches).
 * Returns `currentZoom` unchanged when `deltaY === 0` so horizontal gestures never shrink the stage.
 */
export function computeWheelPinchNextZoom(
  currentZoom: number,
  deltaY: number,
  deltaMode = 0,
  opts?: { minZoom?: number; maxZoom?: number },
): number {
  const minZoom = safePositive(opts?.minZoom ?? PORTAL_STAGE_MIN_ZOOM, PORTAL_STAGE_MIN_ZOOM);
  const maxZoom = Math.max(minZoom, safePositive(opts?.maxZoom ?? PORTAL_STAGE_MAX_ZOOM, PORTAL_STAGE_MAX_ZOOM));
  const cur = Math.max(0.25, Math.min(maxZoom, safePositive(currentZoom, 1)));
  if (!Number.isFinite(deltaY) || deltaY === 0) return cur;
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 240 : deltaY;
  const clampedPx = Math.max(-120, Math.min(120, px));
  const isSmoothPinch = deltaMode === 0 && Math.abs(px) < PORTAL_TRACKPAD_PINCH_MAX_ABS_DELTA;
  const factor = isSmoothPinch
    ? Math.exp(-clampedPx * PORTAL_TRACKPAD_PINCH_EXP_GAIN)
    : clampedPx < 0
      ? PORTAL_WHEEL_STEP_FACTOR
      : 1 / PORTAL_WHEEL_STEP_FACTOR;
  const raw = cur * factor;
  const effectiveMin = Math.min(minZoom, cur);
  let clamped = Math.max(effectiveMin, Math.min(maxZoom, raw));
  if (clamped >= minZoom && Math.abs(clamped - 1) <= PORTAL_ZOOM_UNIT_SNAP_EPSILON) {
    clamped = 1;
  }
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Anchors a zoom transition around stage CSS point `(anchorStageX, anchorStageY)` so the exact
 * remote desktop pixel under the user's cursor stays pinned in place while clamping pan safely.
 */
export function computeAnchoredPortalZoom(opts: {
  stageWidth: number;
  stageHeight: number;
  contentWidth: number;
  contentHeight: number;
  currentZoom: number;
  currentPanX: number;
  currentPanY: number;
  nextZoom: number;
  anchorStageX: number;
  anchorStageY: number;
}): { zoom: number; panX: number; panY: number } {
  const sw = safePositive(opts.stageWidth, 1);
  const sh = safePositive(opts.stageHeight, 1);
  const z0 = safePositive(opts.currentZoom, 1);
  const z1 = safePositive(opts.nextZoom, 1);
  const px0 = safeFinite(opts.currentPanX, 0);
  const py0 = safeFinite(opts.currentPanY, 0);
  const ax = safeFinite(opts.anchorStageX, sw / 2);
  const ay = safeFinite(opts.anchorStageY, sh / 2);
  const ratio = z1 / z0;
  const rawPanX = px0 * ratio + (ax - sw / 2) * (1 - ratio);
  const rawPanY = py0 * ratio + (ay - sh / 2) * (1 - ratio);
  const clamped = clampPortalPan(
    { x: rawPanX, y: rawPanY },
    {
      stageWidth: sw,
      stageHeight: sh,
      contentWidth: opts.contentWidth,
      contentHeight: opts.contentHeight,
      zoom: z1,
    },
  );
  return { zoom: z1, panX: clamped.x, panY: clamped.y };
}
