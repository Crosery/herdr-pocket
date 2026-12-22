/** One second of integer-millisecond samples, reported at most twice a second.
 * Aggregate bursts in place. A quiet stream only wakes to expire its last samples. */
const WINDOW_MS = 1_000;
const REPORT_MS = WINDOW_MS / 2;

export function createStreamMeter(publish: (value: { fps: number; kbps: number }) => void) {
  let samples: { at: number; frames: number; bytes: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastFps = 0;
  let lastKbps = 0;
  function measure() {
    timer = undefined;
    const cutoff = Date.now() - WINDOW_MS;
    let fps = 0;
    let bytes = 0;
    let retained = 0;
    for (const sample of samples) {
      if (sample.at <= cutoff) continue;
      samples[retained++] = sample;
      fps += sample.frames;
      bytes += sample.bytes;
    }
    samples.length = retained;
    if (retained) timer = setTimeout(measure, REPORT_MS);
    const kbps = Math.round(bytes / 1024);
    if (fps === lastFps && kbps === lastKbps) return;
    lastFps = fps;
    lastKbps = kbps;
    publish({ fps, kbps });
  }
  return {
    record(bytes: number) {
      const at = Date.now();
      const last = samples.at(-1);
      if (last && last.at === at) {
        last.frames++;
        last.bytes += bytes;
      } else {
        // A delayed event loop or a clock adjustment must not grow the sample queue.
        if (last && last.at > at) samples.length = 0;
        if (samples.length >= WINDOW_MS) samples.shift();
        samples.push({ at, frames: 1, bytes });
      }
      timer ??= setTimeout(measure, REPORT_MS);
    },
    reset() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      samples = [];
      lastFps = lastKbps = 0;
    },
  };
}

/** Decode the exact payload view. The packet is shared by listeners and the preview cache,
 * so its backing buffer must never be transferred or detached here. */
export async function decodePortalJpeg(bytes: Uint8Array, Decoder: typeof ImageDecoder): Promise<VideoFrame> {
  const decoder = new Decoder({ type: "image/jpeg", data: bytes as Uint8Array<ArrayBuffer> });
  try {
    return (await decoder.decode()).image;
  } finally {
    decoder.close();
  }
}

export {
  PortalWebCodecsDecoder,
  WEBCODECS_DESKTOP_MAX_IN_FLIGHT,
  WEBCODECS_PLI_THROTTLE_MS,
  WEBCODECS_STALL_FIRST_FRAME_MS,
  WEBCODECS_STALL_QUEUE_MS,
  WEBCODECS_SW_FATAL_STALL_LIMIT,
  decideWebCodecsStallAction,
  isWebCodecsQueueWedged,
  type DecodedPortalVideoMeta,
  type PortalWebCodecsDecoderOptions,
  type PortalWebCodecsStats,
  type WebCodecsActiveCodec,
  type WebCodecsHwAccel,
  type WebCodecsStallAction,
} from "./portalWebCodecs";

export {
  PORTAL_CAS_DOWNSCALE_STRENGTH,
  PORTAL_CAS_FRAGMENT_SHADER,
  PORTAL_CAS_UPSCALE_STRENGTH,
  PORTAL_CAS_VERTEX_SHADER,
  PORTAL_SNAPSHOT_HANDOFF_SLOTS,
  PortalCrispRenderer,
  PortalSessionLifecycleGuard,
  PortalSnapshotHandoffCache,
  captureCanvasHandoffSnapshot,
  isIntegerPhysicalScale,
  parseCssColorToGlRgba,
  portalSessionLifecycleGuard,
  portalSnapshotHandoff,
  snapCssCoordToDevicePixel,
  snapStageBackingDimensions,
  type PortalDrawableSource,
  type PortalHandoffSnapshot,
  type PortalPresentLayout,
  type PortalRenderBackend,
  type SnappedBackingMetrics,
} from "./portalCrispRenderer";
