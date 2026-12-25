/**
 * Adaptive Text Crispness Refinement + 160x90 Micro-Change 4fps Throttle + `sharp_hold` Policy.
 *
 * Replaces fixed 2+1 sharpening rounds with an adaptive doubling schedule (`100ms -> 1.6s`,
 * bounded at `30s`) that stops as soon as high-bitrate frame debt clears (preserving 0 B/s
 * idle silence). Detects `<1%` micro-changes (cursor blinks / small spinners) on a 160x90
 * luma grid and caps capture at 4fps while honoring a `1.5s` full-FPS grace window after
 * user input.
 */
import {
  PORTAL_ADAPTIVE_REFINE_MAX_DURATION_MS,
  PORTAL_ADAPTIVE_REFINE_MAX_INTERVAL_MS,
  PORTAL_ADAPTIVE_REFINE_START_MS,
  PORTAL_INPUT_FULL_FPS_GRACE_MS,
  PORTAL_MICRO_CHANGE_GRID_HEIGHT,
  PORTAL_MICRO_CHANGE_GRID_WIDTH,
  PORTAL_MICRO_CHANGE_MAX_FPS,
  PORTAL_MICRO_CHANGE_MIN_INTERVAL_MS,
  PORTAL_MICRO_CHANGE_RATIO_THRESHOLD,
  type PortalQualityMode,
} from "@herdr-pocket/protocol";

const LUMA_CELL_DELTA_THRESHOLD = 10;
const MIN_ENCODED_SAMPLE_BYTES = 64;
const ENCODED_SAMPLE_WINDOW_BYTES = 256;
const ENCODED_LEN_DELTA_RATIO_THRESHOLD = 0.05;
const REFINE_IDR_DEBT_UNITS = 3;
const REFINE_MOTION_DEBT_UNITS = 2;
const REFINE_SHARP_HOLD_EXTRA_DEBT = 1;
const REFINE_DEFAULT_MAX_QP = 22;
const REFINE_SHARP_HOLD_MAX_QP = 18;
const REFINE_MOTION_MAX_QP = 34;

export interface AdaptiveRefineDecision {
  shouldRefine: boolean;
  passIndex: number;
  targetMaxQp: number;
  nextDueInMs: number | null;
  debtRemaining: number;
}

export class AdaptiveRefineScheduler {
  private readonly startIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly maxDurationMs: number;

  private activeSinceMs: number | null = null;
  private nextDueAtMs = 0;
  private currentIntervalMs: number;
  private passIndex = 0;
  private debtUnits = 0;
  private qualityMode: PortalQualityMode = "hd60";

  constructor(opts?: {
    startIntervalMs?: number;
    maxIntervalMs?: number;
    maxDurationMs?: number;
    qualityMode?: PortalQualityMode;
  }) {
    this.startIntervalMs = Math.max(20, Math.floor(opts?.startIntervalMs ?? PORTAL_ADAPTIVE_REFINE_START_MS));
    this.maxIntervalMs = Math.max(
      this.startIntervalMs,
      Math.floor(opts?.maxIntervalMs ?? PORTAL_ADAPTIVE_REFINE_MAX_INTERVAL_MS),
    );
    this.maxDurationMs = Math.max(
      this.maxIntervalMs,
      Math.floor(opts?.maxDurationMs ?? PORTAL_ADAPTIVE_REFINE_MAX_DURATION_MS),
    );
    this.currentIntervalMs = this.startIntervalMs;
    if (opts?.qualityMode) this.qualityMode = opts.qualityMode;
  }

  setQualityMode(mode: PortalQualityMode): void {
    this.qualityMode = mode;
  }

  getQualityMode(): PortalQualityMode {
    return this.qualityMode;
  }

  get isRefining(): boolean {
    return this.debtUnits > 0 && this.activeSinceMs !== null;
  }

  /** Marks an IDR keyframe or dirty motion frame, replenishing refinement debt. */
  recordFrameEncoded(kind: "keyframe" | "motion", nowMs: number, encodedBytes = 0, targetBudgetBytes = 0): void {
    const t = Math.floor(nowMs);
    const extraDebt = this.qualityMode === "sharp_hold" ? REFINE_SHARP_HOLD_EXTRA_DEBT : 0;
    const baseDebt = kind === "keyframe" ? REFINE_IDR_DEBT_UNITS : REFINE_MOTION_DEBT_UNITS;
    const highBitrateOverflow = targetBudgetBytes > 0 && encodedBytes > targetBudgetBytes ? 1 : 0;
    this.debtUnits = Math.max(this.debtUnits, baseDebt + extraDebt + highBitrateOverflow);
    this.activeSinceMs = t;
    this.currentIntervalMs = this.startIntervalMs;
    this.nextDueAtMs = t + this.currentIntervalMs;
    this.passIndex = 0;
  }

  /** Evaluates whether an idle refinement pass is due right now; returns `shouldRefine: false` for 0 B/s idle silence. */
  poll(nowMs: number): AdaptiveRefineDecision {
    const t = Math.floor(nowMs);
    if (this.debtUnits <= 0 || this.activeSinceMs === null) {
      return {
        shouldRefine: false,
        passIndex: this.passIndex,
        targetMaxQp: REFINE_MOTION_MAX_QP,
        nextDueInMs: null,
        debtRemaining: 0,
      };
    }
    if (t - this.activeSinceMs > this.maxDurationMs) {
      this.clearDebt();
      return {
        shouldRefine: false,
        passIndex: this.passIndex,
        targetMaxQp: REFINE_MOTION_MAX_QP,
        nextDueInMs: null,
        debtRemaining: 0,
      };
    }
    if (t < this.nextDueAtMs) {
      return {
        shouldRefine: false,
        passIndex: this.passIndex,
        targetMaxQp: this.qualityMode === "sharp_hold" ? REFINE_SHARP_HOLD_MAX_QP : REFINE_DEFAULT_MAX_QP,
        nextDueInMs: this.nextDueAtMs - t,
        debtRemaining: this.debtUnits,
      };
    }

    this.passIndex += 1;
    this.debtUnits = Math.max(0, this.debtUnits - 1);
    const targetMaxQp = this.qualityMode === "sharp_hold" ? REFINE_SHARP_HOLD_MAX_QP : REFINE_DEFAULT_MAX_QP;
    if (this.debtUnits === 0) {
      this.activeSinceMs = null;
      this.nextDueAtMs = 0;
      return {
        shouldRefine: true,
        passIndex: this.passIndex,
        targetMaxQp,
        nextDueInMs: null,
        debtRemaining: 0,
      };
    }

    this.currentIntervalMs = Math.min(this.maxIntervalMs, this.currentIntervalMs * 2);
    this.nextDueAtMs = t + this.currentIntervalMs;
    return {
      shouldRefine: true,
      passIndex: this.passIndex,
      targetMaxQp,
      nextDueInMs: this.currentIntervalMs,
      debtRemaining: this.debtUnits,
    };
  }

  /** Clears remaining refinement debt (e.g. when encoder reports lossless/settled frame). */
  clearDebt(): void {
    this.debtUnits = 0;
    this.activeSinceMs = null;
    this.nextDueAtMs = 0;
    this.currentIntervalMs = this.startIntervalMs;
  }
}

export const MICRO_CHANGE_GRID_CELLS =
  PORTAL_MICRO_CHANGE_GRID_WIDTH * PORTAL_MICRO_CHANGE_GRID_HEIGHT;

/** Downsamples an RGBA/BGRA frame into a compact 160x90 luma grid for O(1) micro-change detection. */
export function downsampleRgbaToLumaGrid160x90(
  pixels: Uint8Array,
  width: number,
  height: number,
  isBgra = false,
): Uint8Array {
  const out = new Uint8Array(MICRO_CHANGE_GRID_CELLS);
  if (width <= 0 || height <= 0 || pixels.byteLength < width * height * 4) return out;
  for (let gy = 0; gy < PORTAL_MICRO_CHANGE_GRID_HEIGHT; gy += 1) {
    const sy = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / PORTAL_MICRO_CHANGE_GRID_HEIGHT));
    const rowOff = sy * width * 4;
    const dstRow = gy * PORTAL_MICRO_CHANGE_GRID_WIDTH;
    for (let gx = 0; gx < PORTAL_MICRO_CHANGE_GRID_WIDTH; gx += 1) {
      const sx = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / PORTAL_MICRO_CHANGE_GRID_WIDTH));
      const idx = rowOff + sx * 4;
      const r = isBgra ? pixels[idx + 2]! : pixels[idx]!;
      const g = pixels[idx + 1]!;
      const b = isBgra ? pixels[idx]! : pixels[idx + 2]!;
      // BT.709 integer luma approximation: (54*R + 183*G + 19*B) >> 8
      out[dstRow + gx] = (54 * r + 183 * g + 19 * b) >> 8;
    }
  }
  return out;
}

/** Computes the fraction [0, 1] of 160x90 luma cells that changed beyond perceptual threshold. */
export function computeLumaGridChangeRatio(prev: Uint8Array | null, next: Uint8Array): number {
  if (!prev || prev.byteLength !== next.byteLength || next.byteLength === 0) return 1;
  let changed = 0;
  for (let i = 0; i < next.byteLength; i += 1) {
    if (Math.abs(next[i]! - prev[i]!) >= LUMA_CELL_DELTA_THRESHOLD) {
      changed += 1;
    }
  }
  return changed / next.byteLength;
}

export interface MicroChangeEvaluation {
  changeRatio: number;
  microChange: boolean;
  inInputGrace: boolean;
  allowEmit: boolean;
  effectiveFpsCap: number | null;
}

export class MicroChangeThrottle {
  private prevGrid: Uint8Array | null = null;
  private prevEncodedSample: Uint8Array | null = null;
  private prevEncodedBytesLen = 0;
  private lastEmittedAtMs = 0;
  private lastInputAtMs = 0;

  recordUserInput(nowMs: number): void {
    this.lastInputAtMs = Math.max(this.lastInputAtMs, Math.floor(nowMs));
  }

  reset(): void {
    this.prevGrid = null;
    this.prevEncodedSample = null;
    this.prevEncodedBytesLen = 0;
    this.lastEmittedAtMs = 0;
  }

  /**
   * Lightweight micro-change gate for encoded image/video frames when raw RGBA pixels are not
   * decoded on the host JS thread: samples 160x90-equivalent uniform byte probes and enforces the
   * same `<1%` -> 4fps throttle + `1.5s` post-input full-FPS grace window.
   */
  evaluateEncodedBytes(bytes: Uint8Array | null | undefined, nowMs: number, forceEmit = false): MicroChangeEvaluation {
    const t = Math.floor(nowMs);
    const inInputGrace = this.lastInputAtMs > 0 && t - this.lastInputAtMs < PORTAL_INPUT_FULL_FPS_GRACE_MS;
    if (!bytes || bytes.byteLength < MIN_ENCODED_SAMPLE_BYTES) {
      this.lastEmittedAtMs = t;
      return { changeRatio: 1, microChange: false, inInputGrace, allowEmit: true, effectiveFpsCap: null };
    }
    const sampleLen = ENCODED_SAMPLE_WINDOW_BYTES;
    const sample = new Uint8Array(sampleLen);
    const step = Math.max(1, Math.floor(bytes.byteLength / sampleLen));
    for (let i = 0; i < sampleLen; i += 1) sample[i] = bytes[(i * step) % bytes.byteLength]!;
    let diff = 0;
    const prev = this.prevEncodedSample;
    if (!prev || this.prevEncodedBytesLen <= 0 || Math.abs(bytes.byteLength - this.prevEncodedBytesLen) > bytes.byteLength * ENCODED_LEN_DELTA_RATIO_THRESHOLD) {
      diff = sampleLen;
    } else {
      for (let i = 0; i < sampleLen; i += 1) {
        if (Math.abs(sample[i]! - prev[i]!) >= LUMA_CELL_DELTA_THRESHOLD) diff += 1;
      }
    }
    const changeRatio = diff / sampleLen;
    const microChange = prev !== null && changeRatio < PORTAL_MICRO_CHANGE_RATIO_THRESHOLD;
    if (forceEmit || !microChange || inInputGrace) {
      this.prevEncodedSample = sample;
      this.prevEncodedBytesLen = bytes.byteLength;
      this.lastEmittedAtMs = t;
      return { changeRatio, microChange, inInputGrace, allowEmit: true, effectiveFpsCap: null };
    }
    const elapsed = t - this.lastEmittedAtMs;
    if (this.lastEmittedAtMs > 0 && elapsed < PORTAL_MICRO_CHANGE_MIN_INTERVAL_MS) {
      return { changeRatio, microChange: true, inInputGrace: false, allowEmit: false, effectiveFpsCap: PORTAL_MICRO_CHANGE_MAX_FPS };
    }
    this.prevEncodedSample = sample;
    this.prevEncodedBytesLen = bytes.byteLength;
    this.lastEmittedAtMs = t;
    return { changeRatio, microChange: true, inInputGrace: false, allowEmit: true, effectiveFpsCap: PORTAL_MICRO_CHANGE_MAX_FPS };
  }

  evaluate(grid: Uint8Array, nowMs: number): MicroChangeEvaluation {
    const t = Math.floor(nowMs);
    const changeRatio = computeLumaGridChangeRatio(this.prevGrid, grid);
    const microChange = changeRatio > 0 && changeRatio < PORTAL_MICRO_CHANGE_RATIO_THRESHOLD;
    const inInputGrace = this.lastInputAtMs > 0 && t - this.lastInputAtMs < PORTAL_INPUT_FULL_FPS_GRACE_MS;

    if (!microChange || inInputGrace) {
      this.prevGrid = new Uint8Array(grid);
      this.lastEmittedAtMs = t;
      return {
        changeRatio,
        microChange,
        inInputGrace,
        allowEmit: true,
        effectiveFpsCap: null,
      };
    }

    const elapsed = t - this.lastEmittedAtMs;
    if (this.lastEmittedAtMs > 0 && elapsed < PORTAL_MICRO_CHANGE_MIN_INTERVAL_MS) {
      return {
        changeRatio,
        microChange: true,
        inInputGrace: false,
        allowEmit: false,
        effectiveFpsCap: PORTAL_MICRO_CHANGE_MAX_FPS,
      };
    }

    this.prevGrid = new Uint8Array(grid);
    this.lastEmittedAtMs = t;
    return {
      changeRatio,
      microChange: true,
      inInputGrace: false,
      allowEmit: true,
      effectiveFpsCap: PORTAL_MICRO_CHANGE_MAX_FPS,
    };
  }
}

/**
 * Computes effective target width under ABR, locking resolution when `qualityMode === "sharp_hold"`.
 */
export function resolveAdaptiveTargetWidth(opts: {
  qualityMode: PortalQualityMode;
  requestedMaxWidth: number;
  proposedAbrWidth: number;
}): number {
  if (opts.qualityMode === "sharp_hold") {
    return opts.requestedMaxWidth;
  }
  return opts.proposedAbrWidth;
}
