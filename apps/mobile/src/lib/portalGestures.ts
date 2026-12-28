/**
 * Pure, zero-RN-dependency remote desktop touch gesture classifier, viewport transform math,
 * landscape stage coordinate mapper, and binary-frame URI resolver for MobilePortalModal (Issue #56).
 */
import type { PortalFramePayload } from "@herdr-pocket/protocol";
import { bytesToBase64 } from "./filePreview";

// ---------------------------------------------------------------------------
// Named Gesture & Viewport Constants
// ---------------------------------------------------------------------------

/** Minimum pinch-zoom factor (1.0x = fit stage). */
export const PORTAL_ZOOM_MIN = 1.0;

/** Maximum pinch-zoom factor (4.0x). */
export const PORTAL_ZOOM_MAX = 4.0;

/** Epsilon below which zoom snaps cleanly back to 1.0x with zero pan offset. */
export const PORTAL_ZOOM_SNAP_EPSILON = 0.02;

/** Single-finger hold duration required to enter automatic drag mode without toggling drag-lock. */
export const PORTAL_LONG_PRESS_DRAG_MS = 350;

/** Maximum single-finger drift (px) allowed before the long-press timer cancels. */
export const PORTAL_LONG_PRESS_MOVE_SLOP_PX = 10;

/** Maximum duration (ms) for a two-finger quick tap to classify as a right-click. */
export const PORTAL_TWO_FINGER_TAP_MAX_MS = 260;

/** Maximum finger travel (px) for a two-finger quick tap. */
export const PORTAL_TWO_FINGER_TAP_MAX_MOVE_PX = 12;

/** Maximum pinch distance change (px) allowed before a two-finger gesture becomes pinch-zoom. */
export const PORTAL_TWO_FINGER_TAP_MAX_PINCH_DELTA_PX = 12;

/** Minimum fractional pinch scale delta (6%) that classifies a two-finger gesture as pinch-zoom. */
export const PORTAL_PINCH_THRESHOLD_RATIO = 0.06;

/** Minimum cumulative vertical midpoint delta (px) to trigger two-finger wheel scroll. */
export const PORTAL_TWO_FINGER_SCROLL_MIN_DY_PX = 4;

/** Minimum cumulative horizontal midpoint delta (px) to trigger two-finger horizontal wheel scroll. */
export const PORTAL_TWO_FINGER_SCROLL_MIN_DX_PX = 4;

/** Vertical-to-horizontal ratio required to lock a parallel two-finger drag as vertical scroll. */
export const PORTAL_TWO_FINGER_SCROLL_AXIS_RATIO = 1.35;

/** Max time (ms) after a quick tap for a follow-up touch-and-drag to enter double-tap-and-hold drag. */
export const PORTAL_DOUBLE_TAP_DRAG_WINDOW_MS = 280;

/** Max distance (px) between the first tap and second touch-down to arm double-tap-and-hold drag. */
export const PORTAL_DOUBLE_TAP_DRAG_MAX_DIST_PX = 28;

/** Minimum travel (px) on the armed second touch to promote into active drag-and-drop. */
export const PORTAL_DOUBLE_TAP_DRAG_START_MOVE_PX = 4;

/** Multiplier converting two-finger vertical touch delta (px) into remote wheel deltaY. */
export const PORTAL_WHEEL_GAIN = 2.6;

/** Maximum duration (ms) for a single-finger quick tap to classify as a left-click. */
export const PORTAL_SINGLE_TAP_MAX_MS = 260;

/** Maximum drift (px) for a single-finger quick tap to classify as a left-click. */
export const PORTAL_SINGLE_TAP_MAX_MOVE_PX = 10;

/** Minimum midpoint drift (px) while zoomed in to begin two-finger viewport panning. */
export const PORTAL_TWO_FINGER_PAN_MIN_MOVE_PX = 6;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TouchSample {
  id?: string | number;
  x: number;
  y: number;
}

export interface PortalViewportTransform {
  zoom: number;
  panX: number;
  panY: number;
}

export interface PortalStageGeometry {
  width: number;
  height: number;
  rotateDeg: 0 | 90;
}

export type TwoFingerGestureMode = "undecided" | "pinch_pan" | "scroll";

export type PortalGestureDecision =
  | { kind: "none" }
  | { kind: "viewport"; viewport: PortalViewportTransform }
  | { kind: "wheel"; deltaX: number; deltaY: number; midX: number; midY: number }
  | { kind: "right_click"; x: number; y: number }
  | { kind: "left_click"; x: number; y: number }
  | { kind: "drag_start"; x: number; y: number }
  | { kind: "drag_move"; x: number; y: number; dx: number; dy: number }
  | { kind: "drag_end"; x: number; y: number }
  | { kind: "move"; x: number; y: number; dx: number; dy: number };

// ---------------------------------------------------------------------------
// Binary / Base64 Frame URI Resolution
// ---------------------------------------------------------------------------

/**
 * Resolves a mobile `<Image source={{ uri }} />` URI from a `PortalFramePayload`.
 * Supports both binary `rawBytes` frames (decoded from `PKF1` direct links) and legacy JSON
 * base64 `data` frames (relay or older hosts), returning `null` if neither carries valid bytes.
 */
export function resolveMobilePortalFrameUri(
  frame: Pick<PortalFramePayload, "mime" | "data" | "rawBytes"> | null | undefined,
): string | null {
  if (!frame) return null;
  const mime = frame.mime && frame.mime.trim() ? frame.mime.trim() : "image/jpeg";
  if (frame.rawBytes && frame.rawBytes.byteLength > 0) {
    return `data:${mime};base64,${bytesToBase64(frame.rawBytes)}`;
  }
  if (typeof frame.data === "string" && frame.data.length > 0) {
    return `data:${mime};base64,${frame.data}`;
  }
  return null;
}

/** Computes accurate frame payload byte length for bandwidth metering across binary & base64 frames. */
export function measurePortalFrameBytes(
  frame: Pick<PortalFramePayload, "byteLength" | "rawBytes" | "data">,
): number {
  if (typeof frame.byteLength === "number" && Number.isFinite(frame.byteLength) && frame.byteLength > 0) {
    return frame.byteLength;
  }
  if (frame.rawBytes && frame.rawBytes.byteLength > 0) {
    return frame.rawBytes.byteLength;
  }
  if (typeof frame.data === "string" && frame.data.length > 0) {
    return Math.round((frame.data.length * 3) / 4);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Viewport Clamp & Rotated Landscape Geometry
// ---------------------------------------------------------------------------

/** Clamps zoom into `[1.0, 4.0]` and constrains pan offsets so the remote desktop stays within view. */
export function clampPortalViewport(
  viewport: PortalViewportTransform,
  stageW: number,
  stageH: number,
): PortalViewportTransform {
  const rawZoom = Number.isFinite(viewport.zoom) ? viewport.zoom : PORTAL_ZOOM_MIN;
  const clampedZoom = Math.max(PORTAL_ZOOM_MIN, Math.min(PORTAL_ZOOM_MAX, rawZoom));
  if (clampedZoom <= PORTAL_ZOOM_MIN + PORTAL_ZOOM_SNAP_EPSILON) {
    return { zoom: PORTAL_ZOOM_MIN, panX: 0, panY: 0 };
  }
  const safeW = Math.max(1, Number.isFinite(stageW) ? stageW : 1);
  const safeH = Math.max(1, Number.isFinite(stageH) ? stageH : 1);
  const maxPanX = (safeW * (clampedZoom - 1)) / 2;
  const maxPanY = (safeH * (clampedZoom - 1)) / 2;
  const safePanX = Number.isFinite(viewport.panX) ? viewport.panX : 0;
  const safePanY = Number.isFinite(viewport.panY) ? viewport.panY : 0;
  return {
    zoom: Math.round(clampedZoom * 1000) / 1000,
    panX: Math.max(-maxPanX, Math.min(maxPanX, safePanX)),
    panY: Math.max(-maxPanY, Math.min(maxPanY, safePanY)),
  };
}

/**
 * Computes logical stage dimensions for fullscreen and optional 90-degree rotated landscape-fit.
 * When `rotatedLandscape` is enabled on a portrait container (`containerH > containerW`), the
 * stage dimensions swap and rotate 90deg clockwise so 16:9 desktops fill the screen edge-to-edge.
 */
export function computeLandscapeStageGeometry(opts: {
  containerW: number;
  containerH: number;
  rotatedLandscape: boolean;
}): PortalStageGeometry {
  const safeW = Math.max(1, Number.isFinite(opts.containerW) ? opts.containerW : 1);
  const safeH = Math.max(1, Number.isFinite(opts.containerH) ? opts.containerH : 1);
  if (opts.rotatedLandscape && safeH > safeW) {
    return { width: safeH, height: safeW, rotateDeg: 90 };
  }
  return { width: safeW, height: safeH, rotateDeg: 0 };
}

/** Maps a physical touch coordinate inside the outer stage container into logical canvas coordinates. */
export function mapTouchToLogicalStage(opts: {
  x: number;
  y: number;
  containerW: number;
  containerH: number;
  rotateDeg: 0 | 90;
}): { x: number; y: number } {
  if (opts.rotateDeg === 90) {
    return {
      x: opts.y,
      y: opts.containerW - opts.x,
    };
  }
  return { x: opts.x, y: opts.y };
}

// ---------------------------------------------------------------------------
// Deterministic Multi-Touch Gesture Classifier
// ---------------------------------------------------------------------------

interface SingleFingerSession {
  kind: "single";
  startX: number;
  startY: number;
  prevX: number;
  prevY: number;
  startedAt: number;
  maxTravelPx: number;
  longPressActive: boolean;
  longPressCancelled: boolean;
  doubleTapDragArmed: boolean;
  doubleTapDragActive: boolean;
}

interface TwoFingerSession {
  kind: "two";
  startA: TouchSample;
  startB: TouchSample;
  startDist: number;
  startMidX: number;
  startMidY: number;
  prevMidX: number;
  prevMidY: number;
  startViewport: PortalViewportTransform;
  startedAt: number;
  mode: TwoFingerGestureMode;
  maxFingerTravelPx: number;
  maxPinchDeltaPx: number;
}

function distanceBetween(a: TouchSample, b: TouchSample): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function midpointOf(a: TouchSample, b: TouchSample): { x: number; y: number } {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Pure, clock-injectable remote desktop gesture state machine supporting:
 * - Two-finger pinch-zoom (1.0x..4.0x clamped) + two-finger viewport pan
 * - Two-finger parallel vertical scroll -> wheel events when pinch delta is tiny
 * - Two-finger quick tap -> right-click
 * - Single-finger long-press (~350ms) + drag -> drag_start / drag_move / drag_end
 * - Single-finger quick tap -> left-click, single-finger drag -> cursor move
 */
export class PortalGestureClassifier {
  private session: SingleFingerSession | TwoFingerSession | null = null;
  private viewport: PortalViewportTransform = { zoom: PORTAL_ZOOM_MIN, panX: 0, panY: 0 };
  private stageW = 320;
  private stageH = 240;
  private lastSingleTap: { at: number; x: number; y: number } | null = null;

  setStageSize(width: number, height: number): void {
    this.stageW = Math.max(1, width);
    this.stageH = Math.max(1, height);
    this.viewport = clampPortalViewport(this.viewport, this.stageW, this.stageH);
  }

  setViewport(next: PortalViewportTransform): PortalViewportTransform {
    this.viewport = clampPortalViewport(next, this.stageW, this.stageH);
    return this.viewport;
  }

  getViewport(): PortalViewportTransform {
    return this.viewport;
  }

  isLongPressDragging(): boolean {
    return this.session?.kind === "single" && this.session.longPressActive;
  }

  isDragging(): boolean {
    return this.session?.kind === "single" && (this.session.longPressActive || this.session.doubleTapDragActive);
  }

  getTwoFingerMode(): TwoFingerGestureMode | null {
    return this.session?.kind === "two" ? this.session.mode : null;
  }

  reset(): void {
    this.session = null;
    this.lastSingleTap = null;
  }

  begin(touches: readonly TouchSample[], nowMs: number): PortalGestureDecision {
    if (touches.length >= 2) {
      this.lastSingleTap = null;
      return this.enterTwoFinger(touches[0]!, touches[1]!, nowMs);
    }
    if (touches.length === 1) {
      const t = touches[0]!;
      const prevTap = this.lastSingleTap;
      const doubleTapDragArmed = Boolean(
        prevTap &&
          nowMs - prevTap.at <= PORTAL_DOUBLE_TAP_DRAG_WINDOW_MS &&
          Math.hypot(t.x - prevTap.x, t.y - prevTap.y) <= PORTAL_DOUBLE_TAP_DRAG_MAX_DIST_PX,
      );
      this.session = {
        kind: "single",
        startX: t.x,
        startY: t.y,
        prevX: t.x,
        prevY: t.y,
        startedAt: nowMs,
        maxTravelPx: 0,
        longPressActive: false,
        longPressCancelled: false,
        doubleTapDragArmed,
        doubleTapDragActive: false,
      };
      return { kind: "none" };
    }
    this.session = null;
    return { kind: "none" };
  }

  /**
   * Checks whether an active stationary single-finger touch has reached the long-press threshold
   * (`PORTAL_LONG_PRESS_DRAG_MS`, 350ms). Call from a timer or deterministically in tests.
   */
  checkLongPress(nowMs: number): PortalGestureDecision {
    const s = this.session;
    if (!s || s.kind !== "single" || s.longPressActive || s.longPressCancelled) {
      return { kind: "none" };
    }
    if (nowMs - s.startedAt < PORTAL_LONG_PRESS_DRAG_MS) {
      return { kind: "none" };
    }
    if (s.maxTravelPx > PORTAL_LONG_PRESS_MOVE_SLOP_PX) {
      s.longPressCancelled = true;
      return { kind: "none" };
    }
    s.longPressActive = true;
    return { kind: "drag_start", x: s.prevX, y: s.prevY };
  }

  move(touches: readonly TouchSample[], nowMs: number): PortalGestureDecision {
    if (touches.length >= 2) {
      if (!this.session || this.session.kind !== "two") {
        // Escalating from 1 finger to 2 fingers cleanly cancels pending long-press and starts 2-finger gesture.
        return this.enterTwoFinger(touches[0]!, touches[1]!, nowMs);
      }
      return this.moveTwoFinger(this.session, touches[0]!, touches[1]!);
    }

    if (touches.length === 1) {
      if (!this.session) {
        this.begin(touches, nowMs);
        return { kind: "none" };
      }
      if (this.session.kind === "two") {
        // One finger lifted while finishing a two-finger gesture; wait for full release.
        return { kind: "none" };
      }
      const s = this.session;
      const t = touches[0]!;
      const dx = t.x - s.prevX;
      const dy = t.y - s.prevY;
      s.prevX = t.x;
      s.prevY = t.y;
      const distFromStart = Math.hypot(t.x - s.startX, t.y - s.startY);
      if (distFromStart > s.maxTravelPx) s.maxTravelPx = distFromStart;

      if (s.doubleTapDragArmed && !s.doubleTapDragActive && !s.longPressActive && s.maxTravelPx >= PORTAL_DOUBLE_TAP_DRAG_START_MOVE_PX) {
        s.doubleTapDragActive = true;
        s.longPressCancelled = true;
        this.lastSingleTap = null;
        return { kind: "drag_start", x: t.x, y: t.y };
      }

      if (!s.longPressActive && !s.doubleTapDragActive && !s.longPressCancelled) {
        if (s.maxTravelPx > PORTAL_LONG_PRESS_MOVE_SLOP_PX) {
          s.longPressCancelled = true;
        } else if (nowMs - s.startedAt >= PORTAL_LONG_PRESS_DRAG_MS) {
          s.longPressActive = true;
          return { kind: "drag_start", x: t.x, y: t.y };
        }
      }

      if (s.longPressActive || s.doubleTapDragActive) {
        return { kind: "drag_move", x: t.x, y: t.y, dx, dy };
      }
      return { kind: "move", x: t.x, y: t.y, dx, dy };
    }

    return { kind: "none" };
  }

  end(nowMs: number): PortalGestureDecision {
    const s = this.session;
    this.session = null;
    if (!s) return { kind: "none" };

    if (s.kind === "two") {
      const elapsed = nowMs - s.startedAt;
      if (
        s.mode === "undecided" &&
        elapsed <= PORTAL_TWO_FINGER_TAP_MAX_MS &&
        s.maxFingerTravelPx <= PORTAL_TWO_FINGER_TAP_MAX_MOVE_PX &&
        s.maxPinchDeltaPx <= PORTAL_TWO_FINGER_TAP_MAX_PINCH_DELTA_PX
      ) {
        return { kind: "right_click", x: s.startMidX, y: s.startMidY };
      }
      return { kind: "none" };
    }

    if (s.longPressActive || s.doubleTapDragActive) {
      this.lastSingleTap = null;
      return { kind: "drag_end", x: s.prevX, y: s.prevY };
    }
    const elapsed = nowMs - s.startedAt;
    if (elapsed <= PORTAL_SINGLE_TAP_MAX_MS && s.maxTravelPx <= PORTAL_SINGLE_TAP_MAX_MOVE_PX) {
      this.lastSingleTap = s.doubleTapDragArmed ? null : { at: nowMs, x: s.prevX, y: s.prevY };
      return { kind: "left_click", x: s.prevX, y: s.prevY };
    }
    this.lastSingleTap = null;
    return { kind: "none" };
  }

  private enterTwoFinger(a: TouchSample, b: TouchSample, nowMs: number): PortalGestureDecision {
    const prev = this.session;
    const mid = midpointOf(a, b);
    const startDist = Math.max(1, distanceBetween(a, b));
    this.session = {
      kind: "two",
      startA: { ...a },
      startB: { ...b },
      startDist,
      startMidX: mid.x,
      startMidY: mid.y,
      prevMidX: mid.x,
      prevMidY: mid.y,
      startViewport: { ...this.viewport },
      startedAt: nowMs,
      mode: "undecided",
      maxFingerTravelPx: 0,
      maxPinchDeltaPx: 0,
    };
    if (prev?.kind === "single" && (prev.longPressActive || prev.doubleTapDragActive)) {
      return { kind: "drag_end", x: prev.prevX, y: prev.prevY };
    }
    return { kind: "none" };
  }

  private moveTwoFinger(s: TwoFingerSession, a: TouchSample, b: TouchSample): PortalGestureDecision {
    const dist = Math.max(1, distanceBetween(a, b));
    const mid = midpointOf(a, b);
    const stepDx = mid.x - s.prevMidX;
    const stepDy = mid.y - s.prevMidY;
    s.prevMidX = mid.x;
    s.prevMidY = mid.y;

    const cumDx = mid.x - s.startMidX;
    const cumDy = mid.y - s.startMidY;
    const pinchDeltaPx = Math.abs(dist - s.startDist);
    const pinchRatio = dist / s.startDist;
    if (pinchDeltaPx > s.maxPinchDeltaPx) s.maxPinchDeltaPx = pinchDeltaPx;

    // Pair touches to their closest starting finger so finger index swaps never skew travel.
    const dDirect = Math.hypot(a.x - s.startA.x, a.y - s.startA.y) + Math.hypot(b.x - s.startB.x, b.y - s.startB.y);
    const dSwapped = Math.hypot(a.x - s.startB.x, a.y - s.startB.y) + Math.hypot(b.x - s.startA.x, b.y - s.startA.y);
    const [curA, curB] = dSwapped < dDirect ? [b, a] : [a, b];
    const dxA = curA.x - s.startA.x;
    const dxB = curB.x - s.startB.x;
    const dyA = curA.y - s.startA.y;
    const dyB = curB.y - s.startB.y;
    const travelA = Math.hypot(dxA, dyA);
    const travelB = Math.hypot(dxB, dyB);
    const maxTravel = Math.max(travelA, travelB);
    if (maxTravel > s.maxFingerTravelPx) s.maxFingerTravelPx = maxTravel;

    if (s.mode === "undecided") {
      const pinchTriggered =
        Math.abs(pinchRatio - 1) >= PORTAL_PINCH_THRESHOLD_RATIO ||
        pinchDeltaPx >= PORTAL_TWO_FINGER_TAP_MAX_PINCH_DELTA_PX;

      if (pinchTriggered) {
        s.mode = "pinch_pan";
      } else if (
        s.startViewport.zoom > PORTAL_ZOOM_MIN + PORTAL_ZOOM_SNAP_EPSILON &&
        Math.hypot(cumDx, cumDy) >= PORTAL_TWO_FINGER_PAN_MIN_MOVE_PX
      ) {
        // When zoomed in, prioritize two-finger panning (including vertical pan) so the user can inspect off-screen areas.
        s.mode = "pinch_pan";
      } else {
        const sameVerticalDir = dyA * dyB > 0;
        const sameHorizontalDir = dxA * dxB > 0;
        const dominantVertical =
          Math.abs(cumDy) >= PORTAL_TWO_FINGER_SCROLL_MIN_DY_PX &&
          Math.abs(cumDy) >= Math.abs(cumDx) * PORTAL_TWO_FINGER_SCROLL_AXIS_RATIO;
        const dominantHorizontal =
          Math.abs(cumDx) >= PORTAL_TWO_FINGER_SCROLL_MIN_DX_PX &&
          Math.abs(cumDx) >= Math.abs(cumDy) * PORTAL_TWO_FINGER_SCROLL_AXIS_RATIO;
        const diagonalParallel =
          sameVerticalDir &&
          sameHorizontalDir &&
          Math.hypot(cumDx, cumDy) >= Math.max(PORTAL_TWO_FINGER_SCROLL_MIN_DX_PX, PORTAL_TWO_FINGER_SCROLL_MIN_DY_PX);
        if ((sameVerticalDir && dominantVertical) || (sameHorizontalDir && dominantHorizontal) || diagonalParallel) {
          s.mode = "scroll";
        }
      }
    }

    if (s.mode === "scroll") {
      if (Math.abs(stepDy) < 0.5 && Math.abs(stepDx) < 0.5) return { kind: "none" };
      // Natural mobile scroll: two fingers moving up/left scrolls content down/right (+deltaY/+deltaX).
      const wheelDeltaX = Math.abs(stepDx) >= 0.5 ? Math.round(-stepDx * PORTAL_WHEEL_GAIN) : 0;
      const wheelDeltaY = Math.abs(stepDy) >= 0.5 ? Math.round(-stepDy * PORTAL_WHEEL_GAIN) : 0;
      if (wheelDeltaX === 0 && wheelDeltaY === 0) return { kind: "none" };
      return {
        kind: "wheel",
        deltaX: wheelDeltaX === 0 ? 0 : wheelDeltaX,
        deltaY: wheelDeltaY === 0 ? 0 : wheelDeltaY,
        midX: mid.x,
        midY: mid.y,
      };
    }

    if (s.mode === "pinch_pan") {
      const nextZoom = Math.max(
        PORTAL_ZOOM_MIN,
        Math.min(PORTAL_ZOOM_MAX, s.startViewport.zoom * pinchRatio),
      );
      const scaleChange = nextZoom / Math.max(PORTAL_ZOOM_MIN, s.startViewport.zoom);
      const focalX = s.startMidX - this.stageW / 2;
      const focalY = s.startMidY - this.stageH / 2;
      const nextPanX = (s.startViewport.panX - focalX) * scaleChange + focalX + cumDx;
      const nextPanY = (s.startViewport.panY - focalY) * scaleChange + focalY + cumDy;
      this.viewport = clampPortalViewport(
        { zoom: nextZoom, panX: nextPanX, panY: nextPanY },
        this.stageW,
        this.stageH,
      );
      return { kind: "viewport", viewport: this.viewport };
    }

    return { kind: "none" };
  }
}
