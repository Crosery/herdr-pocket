/**
 * Floating PiP Fast First-Frame Hydration, Placeholder State & Preview Helpers (`pipFastStart.ts`).
 *
 * Extracted from `SessionPortalPiP.tsx` and `AiBrowserFloatingPiP.tsx` so both components stay
 * strictly within their file-size ratchet caps while firing single-shot `portal.frame` capture
 * in parallel with live stream subscription whenever a previewable PiP mounts with no cached frame.
 */
import type { EgoSpacePhase, PortalFramePayload, PortalItem } from "@herdr-pocket/protocol";
import { decodeBase64Fast } from "./filePreview";

/** Maximum cached decoded bitmaps held per `SessionPortalPiP` instance. */
export const PIP_BITMAP_CACHE_MAX = 8;

/** Default fast first-frame preview quality for floating PiP cards. */
export const PIP_FAST_START_DEFAULT_QUALITY = 58;

/** Default fast first-frame max width for floating PiP cards. */
export const PIP_FAST_START_DEFAULT_MAX_WIDTH = 960;

export type SessionPipPlaceholderMode =
  | "error"
  | "loading_live_preview"
  | "ego_status_card"
  | "static_card";

export interface PipFastStartCaptureInput {
  visible: boolean;
  collapsed: boolean;
  canPreview: boolean;
  hasCachedFrame: boolean;
  hasBitmapCache?: boolean;
  streamError?: string;
}

/**
 * True when a visible, expanded, previewable PiP has no rendered/cached frame yet and should
 * immediately dispatch a parallel one-shot `portal.frame` RPC alongside `subscribePortalFrames`.
 */
export function shouldTriggerPipFastStartCapture(input: PipFastStartCaptureInput): boolean {
  return Boolean(
    input.visible &&
      !input.collapsed &&
      input.canPreview &&
      !input.hasCachedFrame &&
      !input.hasBitmapCache &&
      !input.streamError,
  );
}

export interface StartPipStreamFastStartOptions {
  hostId: string;
  portalId: string;
  fps: number;
  maxWidth: number;
  quality: number;
  allowVideoCodecs?: boolean;
  hasCachedFrame: boolean;
  hasBitmapCache?: boolean;
  streamError?: string;
  subscribeFrames: (
    hostId: string,
    portalId: string,
    opts: { fps?: number; maxWidth?: number; quality?: number; allowVideoCodecs?: boolean },
  ) => () => void;
  captureOnce: (
    hostId: string,
    portalId: string,
    opts?: { maxWidth?: number; quality?: number },
  ) => Promise<unknown>;
}

/**
 * Starts a PiP live stream AND fires a parallel one-shot `capturePortalFrameOnce` RPC whenever
 * no cached frame is available yet, bypassing initial stream-setup jitter for immediate first paint.
 */
export function startPipStreamWithFastFirstFrame(opts: StartPipStreamFastStartOptions): () => void {
  const needsImmediateCapture = !opts.hasCachedFrame && !opts.hasBitmapCache && !opts.streamError;
  if (needsImmediateCapture) {
    void opts
      .captureOnce(opts.hostId, opts.portalId, { maxWidth: opts.maxWidth, quality: opts.quality })
      .catch(() => {});
  }
  if (opts.fps <= 0) {
    return () => {};
  }
  return opts.subscribeFrames(opts.hostId, opts.portalId, {
    fps: opts.fps,
    maxWidth: opts.maxWidth,
    quality: opts.quality,
    ...(opts.allowVideoCodecs !== undefined ? { allowVideoCodecs: opts.allowVideoCodecs } : {}),
  });
}

/**
 * Classifies the placeholder surface for `SessionPortalPiP` before frame #1 arrives:
 * - Previewable `egoSpace` (`pagePreview: true`), `browser`, or `window` without `streamError`
 *   renders a live-loading visual skeleton ("正在加载实时画面…") instead of a raw static status card.
 * - Read-only metadata-only `egoSpace` (`!canPreview`) cleanly preserves `"EG 浏览器空间状态"`.
 */
export function resolveSessionPipPlaceholderMode(opts: {
  item: Pick<PortalItem, "kind" | "streamError" | "egoSpace">;
  canPreview: boolean;
  hasStreamFrame: boolean;
}): SessionPipPlaceholderMode {
  if (opts.item.streamError) return "error";
  if (opts.hasStreamFrame) return "static_card";
  if (
    opts.canPreview &&
    (opts.item.egoSpace?.pagePreview || opts.item.kind === "browser" || opts.item.kind === "window")
  ) {
    return "loading_live_preview";
  }
  if (opts.item.egoSpace) return "ego_status_card";
  return "static_card";
}

export function egoPhaseMeta(phase: EgoSpacePhase): { label: string; shortLabel: string; cls: string } {
  switch (phase) {
    case "handoff":
      return { label: "等你接管", shortLabel: "等你", cls: "is-handoff" };
    case "user":
      return { label: "已移交", shortLabel: "接管", cls: "is-user" };
    case "finished":
      return { label: "已完成", shortLabel: "完成", cls: "is-idle" };
    case "idle":
      return { label: "空间就绪", shortLabel: "就绪", cls: "is-idle" };
    default:
      return { label: "AI 操作中", shortLabel: "AI", cls: "is-running" };
  }
}

export function compactTransportLabel(kind: string): string {
  if (kind === "local" || kind === "mapped-tcp-p2p" || kind === "native-udp-p2p") return "直连";
  if (kind === "lan-p2p" || kind === "vpn-p2p" || kind === "webrtc-p2p") return "P2P";
  return "中继";
}

export async function decodePreview(frame: PortalFramePayload): Promise<ImageBitmap | HTMLImageElement> {
  const bytes = frame.rawBytes?.byteLength ? frame.rawBytes : decodeBase64Fast(frame.data);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: frame.mime });
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* WebKit may require the image decoder. */
    }
  }
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function putBitmapCache(
  cache: Map<string, ImageBitmap | HTMLImageElement>,
  portalId: string,
  src: ImageBitmap | HTMLImageElement,
): void {
  const prev = cache.get(portalId);
  if (prev && prev !== src && "close" in prev && typeof prev.close === "function") {
    prev.close();
  }
  cache.delete(portalId);
  cache.set(portalId, src);
  while (cache.size > PIP_BITMAP_CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const evicted = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (evicted && "close" in evicted && typeof evicted.close === "function") {
      evicted.close();
    }
  }
}
