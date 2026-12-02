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
