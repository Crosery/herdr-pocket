import {
  FILE_PREVIEW_STALL_WARN_MS,
  buildFilePreviewErrorData,
  buildFilePreviewReadyData,
  buildFilePreviewStageData,
  buildFilePreviewStallData,
  buildFilePreviewStartData,
  createFileTraceId,
  sanitizeFileExt,
  type FilePreviewStage,
  type FileTransferRoute,
} from "@herdr-pocket/protocol";
import { applog } from "./applog";

export interface MobileFilePreviewTrace {
  readonly traceId: string;
  readonly ext: string;
  stage: (
    stage: FilePreviewStage,
    route: FileTransferRoute,
    meta?: { bytes?: number | null; reason?: string | null },
  ) => void;
  ready: (route: FileTransferRoute, meta?: { bytes?: number | null }) => void;
  error: (
    route: FileTransferRoute,
    stage: FilePreviewStage,
    error: unknown,
    fallbackExhausted: boolean,
    bytes?: number | null,
  ) => void;
  cancel: () => void;
}

/**
 * Sanitized Mobile file preview lifecycle tracer emitting `files.preview.*` to `applog`
 * (which flushes `POST /v1/logs` immediately on `error` / `stall` with zero path/token leaks).
 */
export function formatMobilePreviewRouteBadge(route: FileTransferRoute | null | undefined): string | null {
  if (route === "http-p2p") return "局域网直连";
  if (route === "webrtc") return "P2P 直连";
  if (route === "relay-stream") return "中继流式";
  if (route === "relay-rpc") return "中继读取";
  return null;
}

export function createMobileFilePreviewTrace(opts: {
  pathOrName: string;
  hasDirect: boolean;
  bytes?: number | null;
  stallWarnMs?: number;
}): MobileFilePreviewTrace {
  const traceId = createFileTraceId("pv");
  const ext = sanitizeFileExt(opts.pathOrName);
  const startedAt = Date.now();
  const stallWarnMs = opts.stallWarnMs ?? FILE_PREVIEW_STALL_WARN_MS;
  let route: FileTransferRoute = opts.hasDirect ? "http-p2p" : "relay-rpc";
  let stage: FilePreviewStage = "ticket";
  let bytes: number | null | undefined = opts.bytes;
  let firstByteMs: number | null = null;
  let fallbackCount = 0;
  let finished = false;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStall = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStall = () => {
    clearStall();
    if (finished) return;
    stallTimer = setTimeout(() => {
      if (finished) return;
      applog(
        "warn",
        "files.preview.stall",
        `mobile file preview stalled (${ext})`,
        buildFilePreviewStallData({ traceId, ext, route, stage, ms: Date.now() - startedAt, bytes }),
      );
    }, stallWarnMs);
    (stallTimer as { unref?: () => void }).unref?.();
  };

  applog(
    "info",
    "files.preview.start",
    `mobile file preview start (${ext})`,
    buildFilePreviewStartData({ traceId, ext, bytes, isLocal: false, hasDirect: opts.hasDirect }),
  );
  armStall();

  return {
    traceId,
    ext,
    stage: (nextStage, nextRoute, meta) => {
      if (finished) return;
      const ms = Date.now() - startedAt;
      stage = nextStage;
      route = nextRoute;
      if (meta?.bytes !== undefined) bytes = meta.bytes;
      if (nextStage === "first_byte" && firstByteMs === null) firstByteMs = ms;
      if (nextStage === "fallback") fallbackCount += 1;
      applog(
        "info",
        "files.preview.stage",
        `mobile file preview ${nextStage} (${nextRoute})`,
        buildFilePreviewStageData({
          traceId,
          ext,
          stage: nextStage,
          route: nextRoute,
          ms,
          bytes: meta?.bytes ?? bytes,
          reason: meta?.reason,
        }),
      );
      armStall();
    },
    ready: (finalRoute, meta) => {
      if (finished) return;
      finished = true;
      clearStall();
      applog(
        "info",
        "files.preview.ready",
        `mobile file preview ready (${ext})`,
        buildFilePreviewReadyData({
          traceId,
          ext,
          route: finalRoute,
          totalMs: Date.now() - startedAt,
          firstByteMs,
          bytes: meta?.bytes ?? bytes,
          fallbackCount,
        }),
      );
    },
    error: (errRoute, errStage, error, fallbackExhausted, errBytes) => {
      if (finished) return;
      finished = true;
      clearStall();
      const data = buildFilePreviewErrorData({
        traceId,
        ext,
        route: errRoute,
        stage: errStage,
        ms: Date.now() - startedAt,
        error,
        fallbackExhausted,
        bytes: errBytes ?? bytes,
      });
      applog("error", "files.preview.error", `mobile file preview failed (${ext}, ${data.errorCode})`, data);
    },
    cancel: () => {
      finished = true;
      clearStall();
    },
  };
}
