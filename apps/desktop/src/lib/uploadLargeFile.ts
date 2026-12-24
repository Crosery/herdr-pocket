import {
  DIRECT_PUT_PREFIX,
  FILE_UPLOAD_STALL_WARN_MS,
  buildFileUploadDoneData,
  buildFileUploadErrorData,
  buildFileUploadFallbackData,
  buildFileUploadStallData,
  buildFileUploadStartData,
  createFileTraceId,
  type FileTransferRoute,
} from "@herdr-pocket/protocol";
import { isHttpsOrigin, isLoopbackAddr, type DirectLink } from "./direct";
import { ensureLocalHostDeviceId, localHostIdStore } from "./fonts";
import { setActiveUploadContext } from "./freezeWatchdogClient";
import { logger } from "./log";
import { ensureDirectLinkNow, getDirectEndpoint, getDirectLink, isDirectConnected, rpcCall } from "./relay";

export type UploadTransportKind = "local-http" | "http-p2p" | "webrtc" | "direct-rpc" | "relay";
export type UploadProgressMode = "local" | "p2p" | "relay";

/** Classifies upload transport mode so loopback / local host NEVER displays as remote P2P. */
export function classifyUploadMode(opts: {
  isLocalHost: boolean;
  isLoopbackEndpoint?: boolean;
  viaDirect: boolean;
}): UploadProgressMode {
  if (opts.isLocalHost || opts.isLoopbackEndpoint) return "local";
  return opts.viaDirect ? "p2p" : "relay";
}

/** Formats user-facing attachment upload progress label with honest transport wording. */
export function formatUploadProgressLabel(
  name: string,
  pct: number,
  mode: UploadProgressMode,
): string {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (mode === "local") return `正在发送 ${name} · ${clamped}% (本机直传)`;
  if (mode === "p2p") return `正在上传 ${name} · ${clamped}% (P2P直连)`;
  return `正在上传 ${name} · ${clamped}% (中继上传)`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export const DIRECT_PUT_TIMEOUT_MS = 120_000;
const DIRECT_PUT_STALL_MS = 30_000;
/** Bounded concurrent `terminal.putChunk` RPC workers for fallback chunk uploads. */
export const UPLOAD_RELAY_CONCURRENCY = 4;
/** Maximum transient retry attempts per chunk during concurrent `terminal.putChunk` uploads. */
export const UPLOAD_CHUNK_MAX_RETRIES = 3;
/** Base exponential backoff delay (ms) between retries of a failed upload chunk. */
export const UPLOAD_CHUNK_RETRY_BASE_DELAY_MS = 200;
/** Maximum exponential backoff delay (ms) between retries of a failed upload chunk. */
export const UPLOAD_CHUNK_RETRY_MAX_DELAY_MS = 2_000;
/** Minimum chunk size (256 KiB) honored when partitioning files for `terminal.putChunk`. */
const UPLOAD_MIN_CHUNK_BYTES = 256 * 1024;
/** Default chunk size (2 MiB) when host does not specify `chunkBytes`. */
const UPLOAD_DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024;
/** RPC timeout (ms) per `terminal.putChunk` upload call. */
const UPLOAD_CHUNK_RPC_TIMEOUT_MS = 60_000;
/**
 * Binary P2P/LAN upload threshold (256 KiB): when a direct P2P or LAN link is open, images and
 * files larger than 256 KiB route directly over `uploadRemoteFile` (`hp-put` / `direct-put`)
 * instead of Base64-inflating up to 5 MiB inside `terminal.put`.
 */
export const DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES = 256 * 1024;

function isUploadAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");
}

function isNonRetryableUploadError(err: unknown): boolean {
  if (isUploadAbortError(err)) return true;
  if (!err || typeof err !== "object") return false;
  const code = typeof (err as { code?: unknown }).code === "string"
    ? String((err as { code: string }).code).toLowerCase()
    : "";
  return code === "bad_request" || code === "forbidden" || code === "not_found" || code === "unsupported";
}

function defaultUploadSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ConcurrentChunkUploadOptions {
  file: Blob;
  chunkBytes: number;
  concurrency?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  putChunk: (index: number, dataB64: string, byteLength: number, signal: AbortSignal) => Promise<void>;
  onProgress?: (completedBytes: number, totalBytes: number, pct: number) => void;
}

export interface ConcurrentChunkUploadStats {
  chunksUploaded: number;
  peakInFlight: number;
  retries: number;
}

/**
 * Bounded sliding-window concurrent chunk uploader with exponential backoff retries,
 * abort/error fast cancellation across sibling workers, and strictly monotonic aggregate progress.
 */
export async function uploadChunksConcurrent(
  opts: ConcurrentChunkUploadOptions,
): Promise<ConcurrentChunkUploadStats> {
  const totalSize = opts.file.size;
  if (totalSize <= 0) {
    return { chunksUploaded: 0, peakInFlight: 0, retries: 0 };
  }
  const chunkBytes = Math.max(1, Math.floor(opts.chunkBytes));
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? UPLOAD_RELAY_CONCURRENCY));
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? UPLOAD_CHUNK_MAX_RETRIES));
  const baseDelayMs = Math.max(0, Math.floor(opts.baseRetryDelayMs ?? UPLOAD_CHUNK_RETRY_BASE_DELAY_MS));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(opts.maxRetryDelayMs ?? UPLOAD_CHUNK_RETRY_MAX_DELAY_MS));
  const sleep = opts.sleep ?? defaultUploadSleep;

  const tasks: Array<{ index: number; offset: number; end: number }> = [];
  for (let offset = 0, index = 0; offset < totalSize; offset += chunkBytes, index += 1) {
    tasks.push({ index, offset, end: Math.min(totalSize, offset + chunkBytes) });
  }

  const internalCtrl = new AbortController();
  const onParentAbort = () => internalCtrl.abort(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  if (opts.signal) {
    if (opts.signal.aborted) {
      onParentAbort();
    } else {
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let cursor = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let retries = 0;
  let completedBytes = 0;
  let lastReportedPct = 0;
  let fatalError: unknown = null;

  const worker = async (): Promise<void> => {
    while (fatalError === null && !internalCtrl.signal.aborted) {
      const taskIdx = cursor;
      if (taskIdx >= tasks.length) return;
      cursor += 1;
      const task = tasks[taskIdx]!;

      const slice = opts.file.slice(task.offset, task.end);
      const buf = new Uint8Array(await slice.arrayBuffer());
      const dataB64 = bytesToBase64(buf);

      let attempt = 0;
      for (;;) {
        if (fatalError !== null || internalCtrl.signal.aborted) return;
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          await opts.putChunk(task.index, dataB64, buf.byteLength, internalCtrl.signal);
          break;
        } catch (err) {
          if (internalCtrl.signal.aborted) {
            if (fatalError === null) fatalError = internalCtrl.signal.reason ?? err;
            return;
          }
          if (isNonRetryableUploadError(err) || attempt >= maxRetries) {
            if (fatalError === null) fatalError = err;
            internalCtrl.abort(err);
            return;
          }
          attempt += 1;
          retries += 1;
          const delayMs = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
          try {
            await sleep(delayMs, internalCtrl.signal);
          } catch (sleepErr) {
            if (fatalError === null) fatalError = sleepErr;
            return;
          }
        } finally {
          inFlight -= 1;
        }
      }

      if (fatalError !== null || internalCtrl.signal.aborted) return;
      completedBytes = Math.min(totalSize, completedBytes + buf.byteLength);
      const nextPct = Math.max(
        lastReportedPct,
        Math.min(99, Math.round((completedBytes / Math.max(1, totalSize)) * 100)),
      );
      lastReportedPct = nextPct;
      opts.onProgress?.(completedBytes, totalSize, nextPct);
    }
  };

  try {
    const workerCount = Math.min(concurrency, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (fatalError !== null) throw fatalError;
    if (internalCtrl.signal.aborted) {
      throw internalCtrl.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    return {
      chunksUploaded: tasks.length,
      peakInFlight,
      retries,
    };
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** Formats an IPv4/IPv6/hostname for an HTTP URL without double-bracketing IPv6 addresses (`[::1]`). */
export function formatDirectHttpHost(rawAddr: string): string {
  const trimmed = rawAddr.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return bare.includes(":") ? `[${bare}]` : bare;
}

function postRawDirectPut(
  url: string,
  file: File,
  onProgress?: (pct: number) => void,
): Promise<boolean> {
  if (typeof XMLHttpRequest === "undefined") {
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), DIRECT_PUT_TIMEOUT_MS) : null;
    return fetch(url, { method: "POST", body: file, ...(ac ? { signal: ac.signal } : {}) })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  }
  return new Promise((resolve) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const xhr = new XMLHttpRequest();
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      resolve(ok);
    };
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        try {
          xhr.abort();
        } catch {
          // ignore
        }
        done(false);
      }, DIRECT_PUT_STALL_MS);
    };
    xhr.open("POST", url, true);
    xhr.timeout = DIRECT_PUT_TIMEOUT_MS;
    xhr.upload.onprogress = (ev) => {
      armStall();
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onload = () => done(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => done(false);
    xhr.ontimeout = () => done(false);
    xhr.onabort = () => done(false);
    armStall();
    xhr.send(file);
  });
}

async function waitDirectLink(deviceId: string, waitMs: number): Promise<DirectLink | null> {
  const immediate = getDirectLink(deviceId);
  if (immediate?.open) return immediate;
  ensureDirectLinkNow(deviceId);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    const hit = getDirectLink(deviceId);
    if (hit?.open) return hit;
  }
  return null;
}

/**
 * Uploads a non-image or large file onto a remote computer using:
 * 1. Direct WebRTC binary DataChannel (`hp-put`, works across NAT and HTTPS H5);
 * 2. Direct P2P HTTP (`POST /v1/direct-put/<token>` via native tunnel or LAN);
 * 3. Bounded concurrent `terminal.putChunk` RPC fallback (4-lane window with retry & abort).
 */
function mapUploadTransportToRoute(t: UploadTransportKind): FileTransferRoute {
  if (t === "local-http") return "local-http";
  if (t === "http-p2p") return "http-p2p";
  if (t === "webrtc") return "webrtc";
  if (t === "direct-rpc") return "http-p2p";
  return "relay-rpc";
}

export async function uploadRemoteFile(
  deviceId: string,
  agentKey: string,
  file: File,
  onProgress?: (pct: number, viaDirect: boolean, mode: UploadProgressMode) => void,
  signal?: AbortSignal,
): Promise<string> {
  const startedAt = Date.now();
  const traceId = createFileTraceId("up");
  const localHostId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId().catch(() => null));
  const isLocalHost = localHostId !== null && localHostId === deviceId;
  const hasDirectStart = isDirectConnected(deviceId);
  let activeRoute: FileTransferRoute = isLocalHost ? "local-http" : hasDirectStart ? "http-p2p" : "relay-rpc";
  let uploadedBytes = 0;
  let retries = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const clearUploadStall = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armUploadStall = () => {
    clearUploadStall();
    stallTimer = setTimeout(() => {
      logger.warn(
        "files.upload.stall",
        `file upload stalled (${activeRoute})`,
        buildFileUploadStallData({
          traceId,
          ext: file.name,
          route: activeRoute,
          ms: Date.now() - startedAt,
          bytes: uploadedBytes,
          totalBytes: file.size,
        }),
      );
    }, FILE_UPLOAD_STALL_WARN_MS);
    (stallTimer as { unref?: () => void }).unref?.();
  };
  const reportProgress = (pct: number, viaDirect: boolean, nextMode: UploadProgressMode) => {
    uploadedBytes = Math.round((Math.max(0, Math.min(100, pct)) / 100) * file.size);
    armUploadStall();
    onProgress?.(pct, viaDirect, nextMode);
  };
  setActiveUploadContext(traceId);
  logger.info(
    "files.upload.start",
    "files.upload.start",
    buildFileUploadStartData({
      traceId,
      ext: file.name,
      bytes: file.size,
      isLocal: isLocalHost,
      hasDirect: hasDirectStart,
    }),
  );
  armUploadStall();
  let begin: { uploadId: string; chunkBytes: number; directToken?: string };
  try {
    begin = await rpcCall(
      deviceId,
      "terminal.putBegin",
      {
        agent: agentKey,
        name: file.name || "file",
        mime: file.type || "application/octet-stream",
        totalBytes: file.size,
      },
      30_000,
    );
  } catch (err) {
    clearUploadStall();
    setActiveUploadContext(null, traceId);
    logger.error(
      "files.upload.error",
      "files.upload.error",
      buildFileUploadErrorData({
        traceId,
        ext: file.name,
        route: activeRoute,
        ms: Date.now() - startedAt,
        error: err,
        bytes: 0,
        retries: 0,
      }),
    );
    throw err;
  }

  let uploadedDirect = false;
  let transport: UploadTransportKind = "relay";
  let mode: UploadProgressMode = isLocalHost ? "local" : "relay";
  try {
    if (begin.directToken) {
      const link = await waitDirectLink(deviceId, 1200);
      if (link?.open) {
        if (link.transportKind === "webrtc" && !isLocalHost && !link.isDegradedForFileTransfer()) {
          mode = "p2p";
          activeRoute = "webrtc";
          reportProgress(0, true, mode);
          uploadedDirect = await link.putFile(begin.directToken, file, (pct) => reportProgress(pct, true, "p2p"));
          if (uploadedDirect) transport = "webrtc";
          else {
            logger.warn(
              "files.upload.fallback",
              "upload fallback webrtc -> http/relay",
              buildFileUploadFallbackData({
                traceId,
                ext: file.name,
                fromRoute: "webrtc",
                toRoute: "relay-rpc",
                ms: Date.now() - startedAt,
                reason: "webrtc_put_failed",
                bytes: file.size,
              }),
            );
          }
        }
        if (!uploadedDirect) {
          const ep = getDirectEndpoint(deviceId);
          const isLoopback = Boolean(ep && isLoopbackAddr(ep.addr));
          if (ep && ep.port > 0 && (!isHttpsOrigin() || isLoopback)) {
            const host = formatDirectHttpHost(ep.addr);
            const url = `http://${host}:${ep.port}${DIRECT_PUT_PREFIX}/${encodeURIComponent(begin.directToken)}`;
            const httpMode = classifyUploadMode({
              isLocalHost,
              isLoopbackEndpoint: isLoopback,
              viaDirect: true,
            });
            mode = httpMode;
            activeRoute = httpMode === "local" ? "local-http" : "http-p2p";
            reportProgress(0, true, httpMode);
            uploadedDirect = await postRawDirectPut(url, file, (pct) => reportProgress(pct, true, httpMode));
            if (uploadedDirect) transport = httpMode === "local" ? "local-http" : "http-p2p";
            else {
              logger.warn(
                "files.upload.fallback",
                "upload fallback direct-http -> relay-rpc",
                buildFileUploadFallbackData({
                  traceId,
                  ext: file.name,
                  fromRoute: activeRoute,
                  toRoute: "relay-rpc",
                  ms: Date.now() - startedAt,
                  reason: "direct_http_put_failed",
                  bytes: file.size,
                }),
              );
            }
          }
        }
      }
    }

    if (!uploadedDirect) {
      const directNow = isDirectConnected(deviceId);
      if (directNow) transport = "direct-rpc";
      activeRoute = mapUploadTransportToRoute(transport);
      mode = classifyUploadMode({ isLocalHost, viaDirect: directNow });
      const chunkBytes = Math.max(UPLOAD_MIN_CHUNK_BYTES, begin.chunkBytes || UPLOAD_DEFAULT_CHUNK_BYTES);
      const stats = await uploadChunksConcurrent({
        file,
        chunkBytes,
        concurrency: UPLOAD_RELAY_CONCURRENCY,
        maxRetries: UPLOAD_CHUNK_MAX_RETRIES,
        signal,
        putChunk: async (index, dataB64) => {
          await rpcCall(
            deviceId,
            "terminal.putChunk",
            {
              uploadId: begin.uploadId,
              index,
              data: dataB64,
            },
            UPLOAD_CHUNK_RPC_TIMEOUT_MS,
          );
        },
        onProgress: (_completedBytes, _totalBytes, pct) => {
          const directChunk = isDirectConnected(deviceId);
          const chunkMode = classifyUploadMode({ isLocalHost, viaDirect: directChunk });
          mode = chunkMode;
          reportProgress(pct, directChunk, chunkMode);
        },
      });
      retries = stats.retries;
    }

    const fin = await rpcCall(deviceId, "terminal.putFinish", { uploadId: begin.uploadId }, 60_000);
    const viaDirect = uploadedDirect || isDirectConnected(deviceId);
    const finalMode = classifyUploadMode({
      isLocalHost,
      isLoopbackEndpoint: transport === "local-http",
      viaDirect,
    });
    const finalRoute = mapUploadTransportToRoute(transport);
    onProgress?.(100, viaDirect, finalMode);
    logger.info(
      "files.upload.done",
      "files.upload.done",
      buildFileUploadDoneData({
        traceId,
        ext: file.name,
        route: finalRoute,
        bytes: file.size,
        totalMs: Date.now() - startedAt,
        retries,
      }),
    );
    return fin.path;
  } catch (err) {
    logger.error(
      "files.upload.error",
      "files.upload.error",
      buildFileUploadErrorData({
        traceId,
        ext: file.name,
        route: mapUploadTransportToRoute(transport),
        ms: Date.now() - startedAt,
        error: err,
        bytes: uploadedBytes || file.size,
        retries,
      }),
    );
    void rpcCall(deviceId, "terminal.putAbort", { uploadId: begin.uploadId }).catch(() => {});
    throw err;
  } finally {
    clearUploadStall();
    setActiveUploadContext(null, traceId);
  }
}
