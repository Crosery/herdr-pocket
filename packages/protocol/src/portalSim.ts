/**
 * Deterministic weak-network discrete-event simulator and Glass-to-Glass (G2G)
 * latency / FPS-jitter benchmark scaffold for low-latency portal verification.
 *
 * Pure in-memory & 100% seeded-deterministic (zero wall-clock nondeterminism,
 * zero external dependencies) so PR CI, performance gates, and mutation tests
 * execute identically on every machine.
 */

/** Default simulated IPv6/VPN-safe MTU ceiling for portal media packets. */
export const PORTAL_SIM_DEFAULT_MTU_BYTES = 1_200;
/** Default bounded tail-drop router queue size when not explicitly overridden. */
export const PORTAL_SIM_DEFAULT_QUEUE_BYTES = 256 * 1024;
/** Warmup frame count discarded before steady-state latency/FPS percentile calculation. */
export const PORTAL_BENCH_DEFAULT_WARMUP_FRAMES = 30;
/** Structured machine-readable performance marker consumed by `scripts/verify/perf.mjs`. */
export const PORTAL_PERF_RESULT_MARKER = "__PERF_RESULT__:";

/** Wave 1 quantitative Gate G1 budgets (ms / fps). */
export const PORTAL_G1_BUDGETS = {
  lan: { p50Ms: 16, p95Ms: 28, p99Ms: 40 },
  wanP2p: { p50Ms: 55, p95Ms: 85, p99Ms: 110 },
  relay: { p50Ms: 70, p95Ms: 105, p99Ms: 140 },
  cadence60Hz: { minFps: 58, p95GapMs: 22, p99GapMs: 30, marginalDecodeP95Ms: 16 },
  cadence120Hz: { minFps: 114, p95GapMs: 11.5, p99GapMs: 16, marginalDecodeP95Ms: 8 },
  idleWakeMs: 50,
} as const;

/** Deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
export function createPortalSimRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

export interface PortalSimBlackholeWindow {
  startMs: number;
  endMs: number;
}

export interface PortalWeakNetProfile {
  seed: number;
  /** Base one-way propagation delay (ms). */
  baseOneWayDelayMs: number;
  /** Symmetric bounded jitter amplitude (+/- jitterMs). */
  jitterMs?: number;
  /** Independent random packet drop probability in `[0, 1]`. */
  lossRate?: number;
  /** Gilbert-Elliott transition probability Good -> Bad (burst loss start). */
  burstLossStartProb?: number;
  /** Gilbert-Elliott probability of remaining in Bad state. */
  burstLossStayProb?: number;
  /** Probability a delivered packet is delayed out-of-order. */
  reorderRate?: number;
  /** Extra delay added to reordered packets (ms). */
  reorderExtraDelayMs?: number;
  /** Bottleneck link capacity in bits/sec (0 or Infinity = unlimited). */
  bandwidthBps?: number;
  /** Bounded FIFO tail-drop router queue bytes. */
  maxQueueBytes?: number;
  /** Explicit blackhole outage intervals `[startMs, endMs)`. */
  blackholeWindows?: readonly PortalSimBlackholeWindow[];
}

export type PortalSimDropReason = "loss" | "burst_loss" | "queue_tail_drop" | "blackhole";

export interface PortalSimEnqueueResult {
  accepted: boolean;
  deliverAtMs?: number;
  dropReason?: PortalSimDropReason;
  reordered?: boolean;
}

export interface PortalSimPacket<T = Uint8Array> {
  id: number;
  enqueuedAtMs: number;
  deliverAtMs: number;
  byteLength: number;
  payload: T;
  reordered: boolean;
}

export interface PortalWeakNetStats {
  sentPackets: number;
  deliveredPackets: number;
  droppedLoss: number;
  droppedBurst: number;
  droppedQueue: number;
  droppedBlackhole: number;
  reorderedPackets: number;
  sentBytes: number;
  deliveredBytes: number;
  inFlightPackets: number;
}

/**
 * Pure discrete-event weak-network simulator modeling propagation delay, jitter,
 * independent & Gilbert-Elliott burst loss, step bandwidth throttling, tail-drop queues,
 * packet reordering, and blackhole windows.
 */
export class PortalWeakNetSimulator<T = Uint8Array> {
  private readonly rng: () => number;
  private baseOneWayDelayMs: number;
  private jitterMs: number;
  private lossRate: number;
  private burstLossStartProb: number;
  private burstLossStayProb: number;
  private reorderRate: number;
  private reorderExtraDelayMs: number;
  private bandwidthBps: number;
  private maxQueueBytes: number;
  private blackholeWindows: PortalSimBlackholeWindow[];

  private inBurstBadState = false;
  private nextPacketId = 1;
  private serializerFreeAtMs = 0;
  private queuedBytes = 0;
  private queue: PortalSimPacket<T>[] = [];
  private readonly counters: Omit<PortalWeakNetStats, "inFlightPackets"> = {
    sentPackets: 0,
    deliveredPackets: 0,
    droppedLoss: 0,
    droppedBurst: 0,
    droppedQueue: 0,
    droppedBlackhole: 0,
    reorderedPackets: 0,
    sentBytes: 0,
    deliveredBytes: 0,
  };

  constructor(profile: PortalWeakNetProfile) {
    this.rng = createPortalSimRng(profile.seed);
    this.baseOneWayDelayMs = Math.max(0, profile.baseOneWayDelayMs);
    this.jitterMs = Math.max(0, profile.jitterMs ?? 0);
    this.lossRate = Math.max(0, Math.min(1, profile.lossRate ?? 0));
    this.burstLossStartProb = Math.max(0, Math.min(1, profile.burstLossStartProb ?? 0));
    this.burstLossStayProb = Math.max(0, Math.min(1, profile.burstLossStayProb ?? 0));
    this.reorderRate = Math.max(0, Math.min(1, profile.reorderRate ?? 0));
    this.reorderExtraDelayMs = Math.max(0, profile.reorderExtraDelayMs ?? 12);
    this.bandwidthBps = profile.bandwidthBps ?? 0;
    this.maxQueueBytes = profile.maxQueueBytes ?? PORTAL_SIM_DEFAULT_QUEUE_BYTES;
    this.blackholeWindows = [...(profile.blackholeWindows ?? [])];
  }

  /** Applies an instantaneous step bandwidth change (e.g., 20 Mbps -> 1 Mbps -> 20 Mbps). */
  setBandwidthBps(bandwidthBps: number, nowMs: number): void {
    this.releaseSerializedQueue(nowMs);
    this.bandwidthBps = Math.max(0, bandwidthBps);
  }

  /** Dynamically updates loss/jitter parameters mid-run for multi-phase chaos tests. */
  setImpairments(patch: {
    baseOneWayDelayMs?: number;
    jitterMs?: number;
    lossRate?: number;
    reorderRate?: number;
    blackholeWindows?: readonly PortalSimBlackholeWindow[];
  }): void {
    if (patch.baseOneWayDelayMs !== undefined) this.baseOneWayDelayMs = Math.max(0, patch.baseOneWayDelayMs);
    if (patch.jitterMs !== undefined) this.jitterMs = Math.max(0, patch.jitterMs);
    if (patch.lossRate !== undefined) this.lossRate = Math.max(0, Math.min(1, patch.lossRate));
    if (patch.reorderRate !== undefined) this.reorderRate = Math.max(0, Math.min(1, patch.reorderRate));
    if (patch.blackholeWindows !== undefined) this.blackholeWindows = [...patch.blackholeWindows];
  }

  private isInBlackhole(nowMs: number): boolean {
    for (const w of this.blackholeWindows) {
      if (nowMs >= w.startMs && nowMs < w.endMs) return true;
    }
    return false;
  }

  private releaseSerializedQueue(nowMs: number): void {
    if (this.bandwidthBps <= 0 || !Number.isFinite(this.bandwidthBps)) {
      this.queuedBytes = 0;
      this.serializerFreeAtMs = Math.max(this.serializerFreeAtMs, nowMs);
      return;
    }
    if (nowMs >= this.serializerFreeAtMs) {
      this.queuedBytes = 0;
      this.serializerFreeAtMs = nowMs;
    } else {
      const remainingMs = this.serializerFreeAtMs - nowMs;
      this.queuedBytes = Math.ceil((remainingMs * this.bandwidthBps) / 8_000);
    }
  }

  enqueue(payload: T, nowMs: number, explicitByteLength?: number): PortalSimEnqueueResult {
    const byteLength =
      explicitByteLength ??
      (payload instanceof Uint8Array ? payload.byteLength : PORTAL_SIM_DEFAULT_MTU_BYTES);
    this.counters.sentPackets += 1;
    this.counters.sentBytes += byteLength;
    this.releaseSerializedQueue(nowMs);

    if (this.isInBlackhole(nowMs)) {
      this.counters.droppedBlackhole += 1;
      return { accepted: false, dropReason: "blackhole" };
    }

    // Gilbert-Elliott 2-state burst loss model
    if (this.burstLossStartProb > 0 || this.inBurstBadState) {
      const rBurst = this.rng();
      if (this.inBurstBadState) {
        this.inBurstBadState = rBurst < this.burstLossStayProb;
      } else {
        this.inBurstBadState = rBurst < this.burstLossStartProb;
      }
      if (this.inBurstBadState) {
        this.counters.droppedBurst += 1;
        return { accepted: false, dropReason: "burst_loss" };
      }
    }

    // Independent random loss
    if (this.lossRate > 0 && this.rng() < this.lossRate) {
      this.counters.droppedLoss += 1;
      return { accepted: false, dropReason: "loss" };
    }

    // Bottleneck serialization & tail-drop router queue
    let serializationEndMs = nowMs;
    if (this.bandwidthBps > 0 && Number.isFinite(this.bandwidthBps)) {
      if (this.queuedBytes + byteLength > this.maxQueueBytes) {
        this.counters.droppedQueue += 1;
        return { accepted: false, dropReason: "queue_tail_drop" };
      }
      const serialMs = (byteLength * 8_000) / this.bandwidthBps;
      const startMs = Math.max(nowMs, this.serializerFreeAtMs);
      serializationEndMs = startMs + serialMs;
      this.serializerFreeAtMs = serializationEndMs;
      this.queuedBytes += byteLength;
    }

    // Triangular jitter centered at 0 within [-jitterMs, +jitterMs]
    const jitter = this.jitterMs > 0 ? (this.rng() - this.rng()) * this.jitterMs : 0;
    const reordered = this.reorderRate > 0 && this.rng() < this.reorderRate;
    const reorderExtra = reordered ? this.reorderExtraDelayMs * (0.5 + this.rng()) : 0;
    if (reordered) this.counters.reorderedPackets += 1;

    const deliverAtMs = Math.max(nowMs, serializationEndMs + this.baseOneWayDelayMs + jitter + reorderExtra);
    const pkt: PortalSimPacket<T> = {
      id: this.nextPacketId++,
      enqueuedAtMs: nowMs,
      deliverAtMs,
      byteLength,
      payload,
      reordered,
    };
    this.queue.push(pkt);
    return { accepted: true, deliverAtMs, reordered };
  }

  /** Drains all packets whose `deliverAtMs <= nowMs`, ordered deterministically by delivery time. */
  drainReady(nowMs: number): PortalSimPacket<T>[] {
    const ready: PortalSimPacket<T>[] = [];
    const pending: PortalSimPacket<T>[] = [];
    for (const pkt of this.queue) {
      if (pkt.deliverAtMs <= nowMs) ready.push(pkt);
      else pending.push(pkt);
    }
    this.queue = pending;
    ready.sort((a, b) => (a.deliverAtMs !== b.deliverAtMs ? a.deliverAtMs - b.deliverAtMs : a.id - b.id));
    for (const pkt of ready) {
      this.counters.deliveredPackets += 1;
      this.counters.deliveredBytes += pkt.byteLength;
    }
    return ready;
  }

  /** Returns the next earliest scheduled delivery timestamp, or `null` if queue is empty. */
  nextDeliverAtMs(): number | null {
    let earliest: number | null = null;
    for (const pkt of this.queue) {
      if (earliest === null || pkt.deliverAtMs < earliest) earliest = pkt.deliverAtMs;
    }
    return earliest;
  }

  stats(): PortalWeakNetStats {
    return {
      ...this.counters,
      inFlightPackets: this.queue.length,
    };
  }
}

// ============================================================================
// G2G Latency & FPS Jitter Benchmark Collector
// ============================================================================

export interface PortalFrameTimingSample {
  seq: number;
  captureUs: number;
  encodeDoneUs?: number;
  netArriveUs?: number;
  decodeStartUs?: number;
  decodeDoneUs?: number;
  presentUs: number;
  byteLength: number;
}

export interface PercentileStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export interface PortalLatencyBenchmarkReport {
  totalFrames: number;
  steadyFrames: number;
  g2gMs: PercentileStats;
  interFrameGapMs: PercentileStats;
  marginalDecodeMs: PercentileStats;
  effectiveFps: number;
  bitrateKbps: number;
}

/** Nearest-rank deterministic percentile computation on a numeric sample array. */
export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(100, percentile));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((clamped / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function summarizeDistribution(values: readonly number[]): PercentileStats {
  if (values.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const pick = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
  return {
    count: sorted.length,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: sorted[sorted.length - 1]!,
    mean: sum / sorted.length,
  };
}

/** Collects frame-level timing samples and computes G2G latency, FPS jitter, and marginal decode stats. */
export class PortalLatencyBenchmarkCollector {
  private readonly samples: PortalFrameTimingSample[] = [];

  record(sample: PortalFrameTimingSample): void {
    this.samples.push(sample);
  }

  summarize(warmupFrames = PORTAL_BENCH_DEFAULT_WARMUP_FRAMES): PortalLatencyBenchmarkReport {
    const skip = Math.min(Math.max(0, warmupFrames), Math.max(0, this.samples.length - 1));
    const steady = this.samples.slice(skip);
    const g2gMs: number[] = [];
    const gapsMs: number[] = [];
    const marginalDecodeMs: number[] = [];
    let totalBytes = 0;

    for (let i = 0; i < steady.length; i++) {
      const cur = steady[i]!;
      totalBytes += cur.byteLength;
      g2gMs.push(Math.max(0, (cur.presentUs - cur.captureUs) / 1_000));
      if (i > 0) {
        const prev = steady[i - 1]!;
        gapsMs.push(Math.max(0, (cur.presentUs - prev.presentUs) / 1_000));
      }
      if (cur.decodeStartUs !== undefined && cur.decodeDoneUs !== undefined) {
        const wallDecode = Math.max(0, (cur.decodeDoneUs - cur.decodeStartUs) / 1_000);
        const prevDone = i > 0 ? steady[i - 1]!.decodeDoneUs : undefined;
        const marginal =
          prevDone !== undefined
            ? Math.min(wallDecode, Math.max(0, (cur.decodeDoneUs - prevDone) / 1_000))
            : wallDecode;
        marginalDecodeMs.push(marginal);
      }
    }

    const spanSec =
      steady.length >= 2
        ? Math.max(0.001, (steady[steady.length - 1]!.presentUs - steady[0]!.presentUs) / 1_000_000)
        : 0;
    const effectiveFps = spanSec > 0 ? (steady.length - 1) / spanSec : 0;
    const bitrateKbps = spanSec > 0 ? (totalBytes * 8) / (spanSec * 1_000) : 0;

    return {
      totalFrames: this.samples.length,
      steadyFrames: steady.length,
      g2gMs: summarizeDistribution(g2gMs),
      interFrameGapMs: summarizeDistribution(gapsMs),
      marginalDecodeMs: summarizeDistribution(marginalDecodeMs),
      effectiveFps,
      bitrateKbps,
    };
  }
}

export interface PerfMetricRecord {
  metric: string;
  measured: number;
  unit: string;
  budget: string;
  pass: boolean;
}

export interface PerfScenarioRecord {
  id: string;
  title: string;
  metrics: PerfMetricRecord[];
}

/** Formats a `__PERF_RESULT__:<json>` line consumable by `scripts/verify/perf.mjs`. */
export function formatPerfResultLine(record: PerfScenarioRecord): string {
  return `${PORTAL_PERF_RESULT_MARKER}${JSON.stringify(record)}`;
}

// ============================================================================
// Post-IDR / Post-Motion Low-QP Sharpening & 0 B/s Idle-Silence Cadence Engine
// ============================================================================

export const PORTAL_CADENCE_POST_IDR_SHARPEN_FRAMES = 2;
export const PORTAL_CADENCE_POST_MOTION_SHARPEN_FRAMES = 1;
export const PORTAL_CADENCE_SHARPEN_MAX_QP = 22;
export const PORTAL_CADENCE_NORMAL_MAX_QP = 34;

export type PortalIdleSilenceDecision =
  | { action: "emit"; forceKeyframe: boolean; maxQp: number; refinementPass: number }
  | { action: "skip_idle" };

/**
 * Deterministic cadence engine matching the native VideoToolbox encoder:
 * emits 2 Post-IDR and 1 Post-Motion low-QP (`<= 22`) text-sharpening P-frames,
 * then suppresses unchanged frames to `0 B/s` until dirty pixels arrive.
 */
export class PortalIdleSilenceController {
  private postIdrRefineLeft = 0;
  private postMotionRefineLeft = 0;
  private hasEmittedFirst = false;
  private idleSilent = false;
  private emittedFrames = 0;
  private suppressedIdleFrames = 0;

  isIdleSilent(): boolean {
    return this.idleSilent;
  }

  stats(): { emittedFrames: number; suppressedIdleFrames: number; idleSilent: boolean } {
    return {
      emittedFrames: this.emittedFrames,
      suppressedIdleFrames: this.suppressedIdleFrames,
      idleSilent: this.idleSilent,
    };
  }

  step(hasDirtyPixels: boolean, forceIdr = false): PortalIdleSilenceDecision {
    if (forceIdr || !this.hasEmittedFirst) {
      this.hasEmittedFirst = true;
      this.postIdrRefineLeft = PORTAL_CADENCE_POST_IDR_SHARPEN_FRAMES;
      this.postMotionRefineLeft = 0;
      this.idleSilent = false;
      this.emittedFrames += 1;
      return { action: "emit", forceKeyframe: true, maxQp: PORTAL_CADENCE_NORMAL_MAX_QP, refinementPass: 0 };
    }
    if (hasDirtyPixels) {
      this.postMotionRefineLeft = PORTAL_CADENCE_POST_MOTION_SHARPEN_FRAMES;
      this.idleSilent = false;
      this.emittedFrames += 1;
      return { action: "emit", forceKeyframe: false, maxQp: PORTAL_CADENCE_NORMAL_MAX_QP, refinementPass: 0 };
    }
    if (this.postIdrRefineLeft > 0) {
      const pass = PORTAL_CADENCE_POST_IDR_SHARPEN_FRAMES - this.postIdrRefineLeft + 1;
      this.postIdrRefineLeft -= 1;
      this.idleSilent = false;
      this.emittedFrames += 1;
      return { action: "emit", forceKeyframe: false, maxQp: PORTAL_CADENCE_SHARPEN_MAX_QP, refinementPass: pass };
    }
    if (this.postMotionRefineLeft > 0) {
      const pass = PORTAL_CADENCE_POST_MOTION_SHARPEN_FRAMES - this.postMotionRefineLeft + 1;
      this.postMotionRefineLeft -= 1;
      this.idleSilent = false;
      this.emittedFrames += 1;
      return { action: "emit", forceKeyframe: false, maxQp: PORTAL_CADENCE_SHARPEN_MAX_QP, refinementPass: pass };
    }
    this.idleSilent = true;
    this.suppressedIdleFrames += 1;
    return { action: "skip_idle" };
  }
}
