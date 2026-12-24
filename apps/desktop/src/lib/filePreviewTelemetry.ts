import {
  FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS,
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
import { setActivePreviewContext } from "./freezeWatchdogClient";
import { logger } from "./log";

export const DOWNLOAD_BLOB_REVOKE_DELAY_MS = 10_000;
export const WORKBENCH_MAX_MOUNTED_WEB_PANES = 6;
export const DIRECT_PREVIEW_BREAKER_COOLDOWN_MS = 30_000;

const directBreakerUntil = new Map<string, number>();

export function tripDirectPreviewBreaker(
  deviceId: string,
  route: FileTransferRoute,
  nowMs = Date.now(),
  cooldownMs = DIRECT_PREVIEW_BREAKER_COOLDOWN_MS,
): void {
  if (!deviceId) return;
  directBreakerUntil.set(`${deviceId}\u0000${route}`, nowMs + cooldownMs);
}

export function isDirectPreviewBreakerOpen(
  deviceId: string | null | undefined,
  route: FileTransferRoute,
  nowMs = Date.now(),
): boolean {
  if (!deviceId) return false;
  const key = `${deviceId}\u0000${route}`;
  const until = directBreakerUntil.get(key);
  if (until === undefined) return false;
  if (nowMs >= until) {
    directBreakerUntil.delete(key);
    return false;
  }
  return true;
}

export function resetDirectPreviewBreakersForTest(): void {
  directBreakerUntil.clear();
}

export interface FirstByteRaceResult<T> {
  timedOut: boolean;
  value: T | null;
}

/**
 * Bounds a direct/P2P transfer operation with a first-byte watchdog (`FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS`):
 * if 0 bytes arrive before timeout, aborts the stuck transport, invokes `onTimeout`, and returns `{ timedOut: true, value: null }`.
 */
export async function raceWithFirstByteTimeout<T>(opts: {
  run: (signal: AbortSignal, markFirstByte: () => void) => Promise<T | null>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTimeout?: () => void;
}): Promise<FirstByteRaceResult<T>> {
  if (opts.signal?.aborted) return { timedOut: false, value: null };
  const timeoutMs = opts.timeoutMs ?? FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS;
  const child = new AbortController();
  let gotFirstByte = false;
  let timedOut = false;
  let settled = false;
  const onParentAbort = () => child.abort(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const markFirstByte = () => {
    if (gotFirstByte) return;
    gotFirstByte = true;
    clearTimer();
  };

  let resolveTimeout!: (v: FirstByteRaceResult<T>) => void;
  const timeoutPromise = new Promise<FirstByteRaceResult<T>>((resolve) => {
    resolveTimeout = resolve;
  });
  timer = setTimeout(() => {
    if (settled || gotFirstByte) return;
    timedOut = true;
    settled = true;
    try {
      child.abort(new DOMException("first_byte_timeout", "AbortError"));
    } catch { /* ignore */ }
    opts.onTimeout?.();
    resolveTimeout({ timedOut: true, value: null });
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  const runPromise: Promise<FirstByteRaceResult<T>> = opts
    .run(child.signal, markFirstByte)
    .then((value) => ({ timedOut, value }))
    .catch(() => ({ timedOut, value: null }));

  try {
    return await Promise.race([runPromise, timeoutPromise]);
  } finally {
    settled = true;
    clearTimer();
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

export interface FilePreviewTraceHandle {
  readonly traceId: string;
  readonly ext: string;
  stage: (stage: FilePreviewStage, route: FileTransferRoute, meta?: { bytes?: number | null; reason?: string | null }) => void;
  ready: (route: FileTransferRoute, meta?: { bytes?: number | null }) => void;
  error: (route: FileTransferRoute, stage: FilePreviewStage, error: unknown, fallbackExhausted: boolean, bytes?: number | null) => void;
  cancel: () => void;
}

/** Full-lifecycle sanitized desktop file preview telemetry tracer (`files.preview.*`). */
export function createFilePreviewTrace(opts: {
  pathOrName: string;
  bytes?: number | null;
  isLocal: boolean;
  hasDirect: boolean;
  directKind?: string | null;
  initialRoute?: FileTransferRoute;
  stallWarnMs?: number;
}): FilePreviewTraceHandle {
  const traceId = createFileTraceId("pv");
  const ext = sanitizeFileExt(opts.pathOrName);
  const startedAt = Date.now();
  const stallWarnMs = opts.stallWarnMs ?? FILE_PREVIEW_STALL_WARN_MS;
  let currentRoute: FileTransferRoute = opts.initialRoute ?? (opts.isLocal ? "local-http" : opts.hasDirect ? "http-p2p" : "relay-rpc");
  let currentStage: FilePreviewStage = "ticket";
  let currentBytes: number | null | undefined = opts.bytes;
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
      const ms = Date.now() - startedAt;
      logger.warn(
        "files.preview.stall",
        `file preview stalled (${ext}, ${currentRoute}/${currentStage}, ${ms}ms)`,
        buildFilePreviewStallData({ traceId, ext, route: currentRoute, stage: currentStage, ms, bytes: currentBytes }),
      );
    }, stallWarnMs);
    (stallTimer as { unref?: () => void }).unref?.();
  };

  setActivePreviewContext({ traceId, ext });
  logger.info(
    "files.preview.start",
    `file preview start (${ext})`,
    buildFilePreviewStartData({ traceId, ext, bytes: opts.bytes, isLocal: opts.isLocal, hasDirect: opts.hasDirect, directKind: opts.directKind }),
  );
  armStall();

  const finishCleanup = () => {
    finished = true;
    clearStall();
    setActivePreviewContext(null, traceId);
  };

  return {
    traceId,
    ext,
    stage: (stage, route, meta) => {
      if (finished) return;
      const ms = Date.now() - startedAt;
      currentStage = stage;
      currentRoute = route;
      if (meta?.bytes !== undefined) currentBytes = meta.bytes;
      if (stage === "first_byte" && firstByteMs === null) firstByteMs = ms;
      if (stage === "fallback") fallbackCount += 1;
      logger.info(
        "files.preview.stage",
        `file preview ${stage} via ${route} (${ms}ms)`,
        buildFilePreviewStageData({ traceId, ext, stage, route, ms, bytes: meta?.bytes ?? currentBytes, reason: meta?.reason }),
      );
      armStall();
    },
    ready: (route, meta) => {
      if (finished) return;
      finishCleanup();
      const totalMs = Date.now() - startedAt;
      logger.info(
        "files.preview.ready",
        `file preview ready (${ext}, ${route}, ${totalMs}ms)`,
        buildFilePreviewReadyData({ traceId, ext, route, totalMs, firstByteMs, bytes: meta?.bytes ?? currentBytes, fallbackCount }),
      );
    },
    error: (route, stage, error, fallbackExhausted, bytes) => {
      if (finished) return;
      finishCleanup();
      const payload = buildFilePreviewErrorData({
        traceId, ext, route, stage, ms: Date.now() - startedAt, error, fallbackExhausted, bytes: bytes ?? currentBytes,
      });
      logger.error("files.preview.error", `file preview failed (${ext}, ${route}/${stage}, ${payload.errorCode})`, payload);
    },
    cancel: () => {
      if (!finished) finishCleanup();
    },
  };
}

export function formatPreviewRouteBadge(route: FileTransferRoute | null | undefined): string | null {
  if (route === "local-http" || route === "local-ipc") return "本机直读";
  if (route === "http-p2p") return "局域网直连";
  if (route === "webrtc") return "P2P 直连";
  if (route === "relay-stream") return "中继流式";
  if (route === "relay-rpc") return "中继读取";
  return null;
}

/** Releases WebKit decoded bitmap memory immediately when closing or switching away from an image tab. */
export function releaseImageElement(img: HTMLImageElement | null): void {
  if (!img) return;
  try {
    img.srcset = "";
    img.removeAttribute("srcset");
    img.src = "";
    img.removeAttribute("src");
  } catch { /* ignore */ }
}

/** Clears an iframe's document backing store before unmount so PDF/HTML sub-frames release memory promptly. */
export function releaseIframeElement(iframe: HTMLIFrameElement | null): void {
  if (!iframe) return;
  try {
    iframe.src = "about:blank";
  } catch { /* ignore */ }
}

export interface BlobUrlPool {
  create: (blob: Blob) => string;
  revoke: (url: string | null | undefined) => void;
  revokeAll: () => void;
  activeCount: () => number;
}

/** Deterministic `blob:` URL tracker guaranteeing 100% matched `URL.revokeObjectURL` on close/tab-switch. */
export function createBlobUrlPool(urlApi: Pick<typeof URL, "createObjectURL" | "revokeObjectURL"> = URL): BlobUrlPool {
  const active = new Set<string>();
  return {
    create: (blob: Blob): string => {
      const url = urlApi.createObjectURL(blob);
      active.add(url);
      return url;
    },
    revoke: (url: string | null | undefined): void => {
      if (!url || !active.has(url)) return;
      active.delete(url);
      urlApi.revokeObjectURL(url);
    },
    revokeAll: (): void => {
      for (const url of active) urlApi.revokeObjectURL(url);
      active.clear();
    },
    activeCount: (): number => active.size,
  };
}
