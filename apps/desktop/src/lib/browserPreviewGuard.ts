/**
 * Pure frontend preview-thumbnail quality guard (`BUG-YTHUMB-004`).
 *
 * Detects degenerate / collapsed / solid-color thumbnails (such as a `1x1` collapsed
 * WebView snapshot upscaled into a flat `#8e6403` mustard-yellow JPEG, pure white, or
 * pure black frames) while accepting minimal real webpages (~2.5% dark text on white)
 * and rich multi-color webpages.
 *
 * Zero React or browser-only globals are required at import time so this module runs
 * cleanly in Node unit tests and SSR.
 */

export interface PreviewQualityResult {
  valid: boolean;
  reason?: string;
  maxChannelStd: number;
  dominantRatio: number;
  width: number;
  height: number;
}

const MIN_PREVIEW_WIDTH = 64;
const MIN_PREVIEW_HEIGHT = 40;
const MIN_PROBE_WIDTH = 16;
const MIN_PROBE_HEIGHT = 10;
const MIN_ASPECT_RATIO = 0.25;
const MAX_ASPECT_RATIO = 5.0;
const FLAT_STD_THRESHOLD = 4.5;
const FLAT_DOMINANT_RATIO_THRESHOLD = 0.97;
const NEAR_MEAN_TOLERANCE = 12;

/** Checks natural preview dimensions and aspect ratio bounds (`width >= 64`, `height >= 40`, aspect in `[0.25, 5.0]`). */
export function isValidPreviewDimensions(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  if (width < MIN_PREVIEW_WIDTH || height < MIN_PREVIEW_HEIGHT) return false;
  const ratio = width / height;
  return ratio >= MIN_ASPECT_RATIO && ratio <= MAX_ASPECT_RATIO;
}

/**
 * Analyzes an RGBA pixel buffer for collapsed dimensions, extreme aspect ratios, and
 * flat / single-color frames (including +/-2 JPEG 8x8 block compression noise).
 *
 * Supports both full-resolution preview buffers (`>= 64x40`) and downsampled canvas
 * probe buffers (`32x20`).
 */
export function analyzePreviewPixels(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): PreviewQualityResult {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      valid: false,
      reason: "invalid_dimensions",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: Number.isFinite(width) ? width : 0,
      height: Number.isFinite(height) ? height : 0,
    };
  }

  const w = Math.floor(width);
  const h = Math.floor(height);
  const ratio = w / h;

  if (w < MIN_PROBE_WIDTH || h < MIN_PROBE_HEIGHT) {
    return {
      valid: false,
      reason: "collapsed_dimensions",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: w,
      height: h,
    };
  }

  if (ratio < MIN_ASPECT_RATIO || ratio > MAX_ASPECT_RATIO) {
    return {
      valid: false,
      reason: "extreme_aspect_ratio",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: w,
      height: h,
    };
  }

  const expectedLen = w * h * 4;
  if (rgba.length < expectedLen) {
    return {
      valid: false,
      reason: "truncated_buffer",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: w,
      height: h,
    };
  }

  const totalPixels = w * h;
  const step = totalPixels > 65_536 ? 2 : 1;

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumR2 = 0;
  let sumG2 = 0;
  let sumB2 = 0;
  let count = 0;
  const buckets = new Int32Array(4096);
  let maxBucket = 0;

  for (let y = 0; y < h; y += step) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x += step) {
      const idx = rowOff + x * 4;
      const r = rgba[idx]!;
      const g = rgba[idx + 1]!;
      const b = rgba[idx + 2]!;
      sumR += r;
      sumG += g;
      sumB += b;
      sumR2 += r * r;
      sumG2 += g * g;
      sumB2 += b * b;
      count += 1;

      const bucketKey = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const nextCount = (buckets[bucketKey] ?? 0) + 1;
      buckets[bucketKey] = nextCount;
      if (nextCount > maxBucket) maxBucket = nextCount;
    }
  }

  if (count === 0) {
    return {
      valid: false,
      reason: "empty_frame",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: w,
      height: h,
    };
  }

  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const varR = Math.max(0, sumR2 / count - meanR * meanR);
  const varG = Math.max(0, sumG2 / count - meanG * meanG);
  const varB = Math.max(0, sumB2 / count - meanB * meanB);
  const maxChannelStd = Math.sqrt(Math.max(varR, varG, varB));

  // Count pixels close to the global mean RGB so flat frames sitting on a 4-bit
  // quantization boundary (e.g. 127..129) still report near-1.0 dominance.
  let nearMeanCount = 0;
  for (let y = 0; y < h; y += step) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x += step) {
      const idx = rowOff + x * 4;
      if (
        Math.abs(rgba[idx]! - meanR) <= NEAR_MEAN_TOLERANCE &&
        Math.abs(rgba[idx + 1]! - meanG) <= NEAR_MEAN_TOLERANCE &&
        Math.abs(rgba[idx + 2]! - meanB) <= NEAR_MEAN_TOLERANCE
      ) {
        nearMeanCount += 1;
      }
    }
  }

  const dominantRatio = Math.max(maxBucket / count, nearMeanCount / count);
  if (maxChannelStd < FLAT_STD_THRESHOLD && dominantRatio >= FLAT_DOMINANT_RATIO_THRESHOLD) {
    return {
      valid: false,
      reason: "solid_color_frame",
      maxChannelStd,
      dominantRatio,
      width: w,
      height: h,
    };
  }

  return {
    valid: true,
    maxChannelStd,
    dominantRatio,
    width: w,
    height: h,
  };
}

/**
 * Decodes a `data:image/...` preview URL onto an offscreen 32x20 browser canvas and runs
 * dimension + pixel-variance checks. Returns `null` when DOM canvas / Image APIs are
 * unavailable (e.g. Node SSR or unit tests).
 */
export async function validatePreviewDataUrlInBrowser(
  dataUrl: string,
): Promise<PreviewQualityResult | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return null;
  }
  const probeCanvas = document.createElement("canvas");
  if (!probeCanvas || typeof probeCanvas.getContext !== "function") {
    return null;
  }
  const probeCtx = probeCanvas.getContext("2d");
  if (!probeCtx || typeof probeCtx.getImageData !== "function") {
    return null;
  }

  if (!dataUrl || !dataUrl.startsWith("data:image/")) {
    return {
      valid: false,
      reason: "invalid_data_url",
      maxChannelStd: 0,
      dominantRatio: 1,
      width: 0,
      height: 0,
    };
  }

  return new Promise<PreviewQualityResult | null>((resolve) => {
    let settled = false;
    const finish = (res: PreviewQualityResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish(null), 3000);

    const img = new Image();
    img.onload = () => {
      const nw = img.naturalWidth || img.width || 0;
      const nh = img.naturalHeight || img.height || 0;
      if (!isValidPreviewDimensions(nw, nh)) {
        finish({
          valid: false,
          reason: "invalid_dimensions",
          maxChannelStd: 0,
          dominantRatio: 1,
          width: nw,
          height: nh,
        });
        return;
      }
      try {
        probeCanvas.width = 32;
        probeCanvas.height = 20;
        probeCtx.clearRect(0, 0, 32, 20);
        probeCtx.drawImage(img, 0, 0, 32, 20);
        const { data } = probeCtx.getImageData(0, 0, 32, 20);
        const res = analyzePreviewPixels(data, 32, 20);
        finish({
          ...res,
          width: nw,
          height: nh,
        });
      } catch {
        finish(null);
      }
    };
    img.onerror = () => {
      finish({
        valid: false,
        reason: "image_decode_failed",
        maxChannelStd: 0,
        dominantRatio: 1,
        width: 0,
        height: 0,
      });
    };
    img.src = dataUrl;
  });
}

// ---------------------------------------------------------------------------
// Deterministic client-side frame-dimension & aspect-ratio flicker guard
// + resize measurement hysteresis (zero magic time windows).
// ---------------------------------------------------------------------------

/** Relative aspect-ratio jump (`|newRatio - committedRatio| / committedRatio`) treated as abrupt. */
export const FRAME_ASPECT_JUMP_THRESHOLD = 0.08;
/** Width or height scale-up factor treated as an abrupt snap (e.g. 1x -> 2x backing echo). */
export const FRAME_SCALE_UP_JUMP_THRESHOLD = 1.35;
/** Width or height scale-down factor treated as an abrupt snap (e.g. 2x -> 1x or 1/4 echo). */
export const FRAME_SCALE_DOWN_JUMP_THRESHOLD = 0.74;
/** Consecutive matching frames required to confirm an unrequested abrupt dimension jump. */
export const FRAME_DIMENSION_CONFIRM_STREAK = 2;
/** Pixel hysteresis deadband (`4px`) to prevent scrollbar/border/DPR resize ping-pong loops. */
export const RESIZE_HYSTERESIS_PX = 4;

export interface FrameDimensions {
  width: number;
  height: number;
}

export interface FrameDimensionGuardState {
  committed: FrameDimensions | null;
  pending: { width: number; height: number; streak: number } | null;
  expectedTarget: FrameDimensions | null;
}

export interface FrameDimensionGuardOptions {
  aspectJumpThreshold?: number;
  scaleUpThreshold?: number;
  scaleDownThreshold?: number;
  confirmStreak?: number;
  matchTolerancePx?: number;
}

export type FrameDimensionGuardReason =
  | "invalid_dimensions"
  | "initial"
  | "matched_resize_target"
  | "stable"
  | "pending_abrupt_jump"
  | "confirmed_transition";

export interface FrameDimensionGuardDecision {
  accept: boolean;
  reason: FrameDimensionGuardReason;
  committed: FrameDimensions | null;
  state: FrameDimensionGuardState;
}

export function createFrameDimensionGuardState(): FrameDimensionGuardState {
  return {
    committed: null,
    pending: null,
    expectedTarget: null,
  };
}

function isValidDims(dims: FrameDimensions | null | undefined): dims is FrameDimensions {
  return Boolean(
    dims &&
      Number.isFinite(dims.width) &&
      Number.isFinite(dims.height) &&
      dims.width > 0 &&
      dims.height > 0,
  );
}

export function setFrameDimensionGuardExpectedTarget(
  state: FrameDimensionGuardState,
  target: FrameDimensions | null,
): FrameDimensionGuardState {
  if (!isValidDims(target)) {
    return { ...state, expectedTarget: null };
  }
  return {
    ...state,
    expectedTarget: {
      width: Math.round(target.width),
      height: Math.round(target.height),
    },
  };
}

function isAbruptDimensionJump(
  base: FrameDimensions,
  candidate: FrameDimensions,
  aspectJumpThreshold: number,
  scaleUpThreshold: number,
  scaleDownThreshold: number,
): boolean {
  const baseRatio = base.width / base.height;
  const candRatio = candidate.width / candidate.height;
  const aspectJump = Math.abs(candRatio - baseRatio) / baseRatio;
  if (aspectJump > aspectJumpThreshold) return true;
  const scaleW = candidate.width / base.width;
  const scaleH = candidate.height / base.height;
  if (scaleW > scaleUpThreshold || scaleW < scaleDownThreshold) return true;
  if (scaleH > scaleUpThreshold || scaleH < scaleDownThreshold) return true;
  return false;
}

function matchesTargetDims(
  target: FrameDimensions,
  candidate: FrameDimensions,
  tolerancePx: number,
  aspectJumpThreshold: number,
  scaleUpThreshold: number,
  scaleDownThreshold: number,
): boolean {
  if (
    Math.abs(candidate.width - target.width) <= tolerancePx &&
    Math.abs(candidate.height - target.height) <= tolerancePx
  ) {
    return true;
  }
  // Allow proportional scaled streams (e.g. relay ABR downscale) that preserve target aspect & scale bounds.
  return !isAbruptDimensionJump(
    target,
    candidate,
    aspectJumpThreshold,
    scaleUpThreshold,
    scaleDownThreshold,
  );
}

/**
 * Pure structural state machine for client-side frame dimension stability.
 *
 * Uses strictly frame-count causality (zero wall-clock / magic time windows):
 * - First valid frame commits immediately.
 * - Frames matching an active client-requested resize target commit immediately (0-frame lag).
 * - Steady frames within threshold commit immediately and reset any pending burst.
 * - Unrequested abrupt aspect-ratio or scale jumps are held as pending until
 *   `confirmStreak` consecutive matching frames prove the new dimensions.
 */
export function stepFrameDimensionGuard(
  state: FrameDimensionGuardState,
  incoming: FrameDimensions,
  opts?: FrameDimensionGuardOptions,
): FrameDimensionGuardDecision {
  if (!isValidDims(incoming)) {
    return {
      accept: false,
      reason: "invalid_dimensions",
      committed: state.committed,
      state,
    };
  }
  const cand: FrameDimensions = {
    width: Math.round(incoming.width),
    height: Math.round(incoming.height),
  };
  const aspectJumpThreshold = opts?.aspectJumpThreshold ?? FRAME_ASPECT_JUMP_THRESHOLD;
  const scaleUpThreshold = opts?.scaleUpThreshold ?? FRAME_SCALE_UP_JUMP_THRESHOLD;
  const scaleDownThreshold = opts?.scaleDownThreshold ?? FRAME_SCALE_DOWN_JUMP_THRESHOLD;
  const confirmStreak = Math.max(1, Math.round(opts?.confirmStreak ?? FRAME_DIMENSION_CONFIRM_STREAK));
  const tolerancePx = Math.max(0, Math.round(opts?.matchTolerancePx ?? RESIZE_HYSTERESIS_PX));

  if (!state.committed) {
    const matchedTarget =
      state.expectedTarget &&
      matchesTargetDims(
        state.expectedTarget,
        cand,
        tolerancePx,
        aspectJumpThreshold,
        scaleUpThreshold,
        scaleDownThreshold,
      );
    const nextState: FrameDimensionGuardState = {
      committed: cand,
      pending: null,
      expectedTarget: matchedTarget ? null : state.expectedTarget,
    };
    return {
      accept: true,
      reason: "initial",
      committed: cand,
      state: nextState,
    };
  }

  if (
    state.expectedTarget &&
    matchesTargetDims(
      state.expectedTarget,
      cand,
      tolerancePx,
      aspectJumpThreshold,
      scaleUpThreshold,
      scaleDownThreshold,
    )
  ) {
    const nextState: FrameDimensionGuardState = {
      committed: cand,
      pending: null,
      expectedTarget: null,
    };
    return {
      accept: true,
      reason: "matched_resize_target",
      committed: cand,
      state: nextState,
    };
  }

  const abrupt = isAbruptDimensionJump(
    state.committed,
    cand,
    aspectJumpThreshold,
    scaleUpThreshold,
    scaleDownThreshold,
  );
  if (!abrupt) {
    const nextState: FrameDimensionGuardState = {
      committed: cand,
      pending: null,
      expectedTarget: state.expectedTarget,
    };
    return {
      accept: true,
      reason: "stable",
      committed: cand,
      state: nextState,
    };
  }

  const matchesPending =
    state.pending !== null &&
    Math.abs(cand.width - state.pending.width) <= tolerancePx &&
    Math.abs(cand.height - state.pending.height) <= tolerancePx;
  const nextStreak = matchesPending ? state.pending!.streak + 1 : 1;

  if (nextStreak >= confirmStreak) {
    const nextState: FrameDimensionGuardState = {
      committed: cand,
      pending: null,
      expectedTarget: null,
    };
    return {
      accept: true,
      reason: "confirmed_transition",
      committed: cand,
      state: nextState,
    };
  }

  const nextState: FrameDimensionGuardState = {
    committed: state.committed,
    pending: { width: cand.width, height: cand.height, streak: nextStreak },
    expectedTarget: state.expectedTarget,
  };
  return {
    accept: false,
    reason: "pending_abrupt_jump",
    committed: state.committed,
    state: nextState,
  };
}

export interface FrameDimensionGuard {
  evaluate: (incoming: FrameDimensions) => FrameDimensionGuardDecision;
  setExpectedTarget: (target: FrameDimensions | null) => void;
  reset: () => void;
  getState: () => FrameDimensionGuardState;
  getCommitted: () => FrameDimensions | null;
}

/** Creates a stateful handle over `stepFrameDimensionGuard` for React components & stream pipelines. */
export function createFrameDimensionGuard(opts?: FrameDimensionGuardOptions): FrameDimensionGuard {
  let state = createFrameDimensionGuardState();
  return {
    evaluate(incoming: FrameDimensions): FrameDimensionGuardDecision {
      const decision = stepFrameDimensionGuard(state, incoming, opts);
      state = decision.state;
      return decision;
    },
    setExpectedTarget(target: FrameDimensions | null): void {
      state = setFrameDimensionGuardExpectedTarget(state, target);
    },
    reset(): void {
      state = createFrameDimensionGuardState();
    },
    getState(): FrameDimensionGuardState {
      return state;
    },
    getCommitted(): FrameDimensions | null {
      return state.committed;
    },
  };
}

export interface QuantizedResizeMeasurement {
  width: number;
  height: number;
  dpr?: number;
}

/**
 * Hysteresis guard for `ResizeObserver` -> state / `portal.resize` (`setViewport`) dispatch.
 * Suppresses sub-threshold (`< RESIZE_HYSTERESIS_PX`) scrollbar/border/DPR rounding jitter
 * so containers never enter a 2-size ping-pong resize loop.
 */
export function shouldCommitResizedMeasurement(
  prev: QuantizedResizeMeasurement | null | undefined,
  next: QuantizedResizeMeasurement,
  hysteresisPx = RESIZE_HYSTERESIS_PX,
): boolean {
  if (!Number.isFinite(next.width) || !Number.isFinite(next.height) || next.width <= 0 || next.height <= 0) {
    return false;
  }
  if (!prev) return true;
  const threshold = Math.max(1, Math.round(hysteresisPx));
  const dw = Math.abs(Math.round(next.width) - Math.round(prev.width));
  const dh = Math.abs(Math.round(next.height) - Math.round(prev.height));
  if (dw >= threshold || dh >= threshold) return true;
  if (
    typeof next.dpr === "number" &&
    typeof prev.dpr === "number" &&
    Number.isFinite(next.dpr) &&
    Number.isFinite(prev.dpr) &&
    Math.abs(next.dpr - prev.dpr) >= 0.01
  ) {
    return true;
  }
  return false;
}
