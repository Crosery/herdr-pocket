/**
 * Pure, dependency-injected mobile large-file upload engine (P1):
 *   1. `terminal.putBegin` -> `{ uploadId, chunkBytes, directToken }`
 *   2. Direct LAN/VPN HTTP streaming (`POST /v1/direct-put/<token>`) directly from staged native file
 *      (zero JS heap inflation, live progress, immediate native abort on cancel)
 *   3. Bounded sliding-window concurrent `terminal.putChunk` RPC fallback
 *      (4 concurrent lanes, exponential backoff retries, sibling fast-cancel, monotonic progress)
 *   4. `terminal.putFinish` -> host-side landed file path
 *   5. Guaranteed `terminal.putAbort` cleanup on any error or user cancellation
 */
import {
  DIRECT_PUT_PREFIX,
  FILE_UPLOAD_STALL_WARN_MS,
  LARGE_PUT_LIMITS,
  PUT_LIMITS,
  buildFileUploadDoneData,
  buildFileUploadErrorData,
  buildFileUploadFallbackData,
  buildFileUploadStallData,
  buildFileUploadStartData,
  createFileTraceId,
  type FileTransferRoute,
} from "@herdr-pocket/protocol";
import type { DirectFileUploadResult } from "../../modules/pocket-native";

/** Bounded concurrent `terminal.putChunk` RPC workers for fallback chunk uploads. */
export const MOBILE_UPLOAD_CONCURRENCY = 4;
/** Maximum transient retry attempts per chunk during concurrent `terminal.putChunk` uploads. */
export const MOBILE_UPLOAD_CHUNK_MAX_RETRIES = 3;
/** Base exponential backoff delay (ms) between retries of a failed upload chunk. */
export const MOBILE_UPLOAD_RETRY_BASE_DELAY_MS = 200;
/** Maximum exponential backoff delay (ms) between retries of a failed upload chunk. */
export const MOBILE_UPLOAD_RETRY_MAX_DELAY_MS = 2_000;
/** Minimum chunk size (256 KiB) honored when partitioning files for `terminal.putChunk`. */
export const MOBILE_UPLOAD_MIN_CHUNK_BYTES = 256 * 1024;
/** Default chunk size (2 MiB) when host does not return `chunkBytes`. */
export const MOBILE_UPLOAD_DEFAULT_CHUNK_BYTES = LARGE_PUT_LIMITS.chunkBytes;
/** Single-file hard ceiling (1 GiB, matching protocol `LARGE_PUT_LIMITS.maxFileBytes`). */
export const MOBILE_UPLOAD_MAX_FILE_BYTES = LARGE_PUT_LIMITS.maxFileBytes;
/** Inline single-RPC `terminal.put` per-file ceiling (5 MiB, matching `PUT_LIMITS.fileBytes`). */
export const MOBILE_UPLOAD_INLINE_FILE_BYTES = PUT_LIMITS.fileBytes;
/** Inline single-RPC `terminal.put` batch ceiling (5 MiB, matching `PUT_LIMITS.totalBytes`). */
export const MOBILE_UPLOAD_INLINE_TOTAL_BYTES = PUT_LIMITS.totalBytes;
/** RPC timeout (ms) for `terminal.putBegin`. */
export const MOBILE_UPLOAD_BEGIN_TIMEOUT_MS = 30_000;
/** RPC timeout (ms) per `terminal.putChunk` call. */
export const MOBILE_UPLOAD_CHUNK_TIMEOUT_MS = 60_000;
/** RPC timeout (ms) for `terminal.putFinish`. */
export const MOBILE_UPLOAD_FINISH_TIMEOUT_MS = 60_000;
/** RPC timeout (ms) for single-call `terminal.put`. */
export const MOBILE_UPLOAD_SMALL_PUT_TIMEOUT_MS = 60_000;
/** Maximum wait (ms) for an already-dialing direct LAN/VPN link before falling back to chunk RPC. */
export const MOBILE_UPLOAD_DIRECT_LINK_WAIT_MS = 1_200;
/** Poll interval (ms) while waiting for a direct LAN/VPN link up to `MOBILE_UPLOAD_DIRECT_LINK_WAIT_MS`. */
export const MOBILE_UPLOAD_DIRECT_POLL_INTERVAL_MS = 80;
/** Percentage ceiling while transfer is in flight (100% is emitted only after `terminal.putFinish`). */
export const MOBILE_UPLOAD_INFLIGHT_MAX_PCT = 99;
/** Final completion percentage. */
export const MOBILE_UPLOAD_COMPLETE_PCT = 100;
/** Default fallback MIME type when OS or extension yields none. */
export const MOBILE_DEFAULT_FILE_MIME = "application/octet-stream";

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

export type MobileUploadMode = "direct" | "relay";

export interface MobileUploadProgress {
  pct: number;
  uploadedBytes: number;
  totalBytes: number;
  mode: MobileUploadMode;
}

export interface MobileLargeFileSource {
  name: string;
  mime: string;
  bytes: number;
  uri?: string;
  /** Optional inline Base64 data (used only when no native staged URI is present). */
  data?: string;
}

export interface MobileUploadLogger {
  (level: "info" | "warn" | "error", kind: string, msg: string, data?: Record<string, unknown>): void;
}

export interface MobileLargeUploadDeps {
  rpcCall: (
    deviceId: string,
    method: "terminal.putBegin" | "terminal.putChunk" | "terminal.putFinish" | "terminal.putAbort",
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  readChunkBase64: (file: MobileLargeFileSource, offset: number, length: number) => Promise<string>;
  directUpload?: (
    url: string,
    file: MobileLargeFileSource,
    uploadId: string,
    onProgress: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ) => Promise<DirectFileUploadResult>;
  rtcPutFile?: (
    deviceId: string,
    directToken: string,
    file: MobileLargeFileSource,
    onProgress: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  hasDirectRtc?: (deviceId: string) => boolean;
  getDirectEndpoint?: (deviceId: string) => { addr: string; port: number } | null;
  ensureDirectLink?: (deviceId: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: MobileUploadLogger;
  stallWarnMs?: number;
  concurrency?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  directWaitMs?: number;
}

export class MobileUploadCancelledError extends Error {
  constructor() {
    super("已取消上传");
    this.name = "AbortError";
  }
}

export function isUploadAbortError(err: unknown): boolean {
  if (err instanceof MobileUploadCancelledError) return true;
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "SendCancelledError";
}

export function isNonRetryableUploadError(err: unknown): boolean {
  if (isUploadAbortError(err)) return true;
  if (!err || typeof err !== "object") return false;
  const rawCode = (err as { code?: unknown }).code;
  const code = typeof rawCode === "string" ? rawCode.toLowerCase() : "";
  return code === "bad_request" || code === "forbidden" || code === "not_found" || code === "unsupported";
}

export function sanitizeUploadMime(rawMime: string | undefined | null): string {
  const clean = typeof rawMime === "string" ? rawMime.split(";")[0]!.trim().toLowerCase() : "";
  if (clean && MIME_RE.test(clean)) return clean;
  return MOBILE_DEFAULT_FILE_MIME;
}

/** Formats an IPv4/IPv6/hostname safely for an HTTP URL without double-bracketing IPv6 literals. */
export function formatMobileDirectHttpHost(rawAddr: string): string {
  const trimmed = rawAddr.trim();
  const bare = trimmed.replace(/^\[+|\]+$/g, "");
  return bare.includes(":") ? `[${bare}]` : bare;
}

export function buildMobileDirectPutUrl(addr: string, port: number, directToken: string): string {
  const host = formatMobileDirectHttpHost(addr);
  return `http://${host}:${port}${DIRECT_PUT_PREFIX}/${encodeURIComponent(directToken)}`;
}

export function defaultMobileUploadSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MobileUploadCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MobileUploadCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Computes exponential backoff delay for retry attempt `1..N`, bounded by `maxDelayMs`. */
export function computeChunkRetryBackoffMs(
  attempt: number,
  baseDelayMs = MOBILE_UPLOAD_RETRY_BASE_DELAY_MS,
  maxDelayMs = MOBILE_UPLOAD_RETRY_MAX_DELAY_MS,
): number {
  const exp = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(maxDelayMs, Math.max(0, baseDelayMs) * Math.pow(2, exp));
}

export interface MobileConcurrentChunkOptions {
  totalBytes: number;
  chunkBytes: number;
  concurrency?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readChunkBase64: (offset: number, length: number) => Promise<string>;
  putChunk: (index: number, dataB64: string, byteLength: number, signal: AbortSignal) => Promise<void>;
  onProgress?: (completedBytes: number, totalBytes: number, pct: number) => void;
}

export interface MobileConcurrentChunkStats {
  chunksUploaded: number;
  peakInFlight: number;
  retries: number;
}

/**
 * Bounded sliding-window concurrent chunk uploader with exponential backoff retries,
 * immediate sibling cancellation on abort/fatal error, and strictly monotonic aggregate progress.
 */
export async function uploadMobileChunksConcurrent(
  opts: MobileConcurrentChunkOptions,
): Promise<MobileConcurrentChunkStats> {
  const totalBytes = Math.floor(opts.totalBytes);
  if (totalBytes <= 0) {
    return { chunksUploaded: 0, peakInFlight: 0, retries: 0 };
  }
  const chunkBytes = Math.max(1, Math.floor(opts.chunkBytes));
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? MOBILE_UPLOAD_CONCURRENCY));
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? MOBILE_UPLOAD_CHUNK_MAX_RETRIES));
  const baseDelayMs = Math.max(0, Math.floor(opts.baseRetryDelayMs ?? MOBILE_UPLOAD_RETRY_BASE_DELAY_MS));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(opts.maxRetryDelayMs ?? MOBILE_UPLOAD_RETRY_MAX_DELAY_MS));
  const sleep = opts.sleep ?? defaultMobileUploadSleep;

  const tasks: Array<{ index: number; offset: number; length: number }> = [];
  for (let offset = 0, index = 0; offset < totalBytes; offset += chunkBytes, index += 1) {
    tasks.push({ index, offset, length: Math.min(chunkBytes, totalBytes - offset) });
  }

  const internalCtrl = new AbortController();
  const onParentAbort = () => internalCtrl.abort(new MobileUploadCancelledError());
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

      let dataB64: string;
      try {
        dataB64 = await opts.readChunkBase64(task.offset, task.length);
      } catch (readErr) {
        if (fatalError === null) fatalError = readErr;
        internalCtrl.abort(readErr);
        return;
      }

      if (fatalError !== null || internalCtrl.signal.aborted) return;

      let attempt = 0;
      for (;;) {
        if (fatalError !== null || internalCtrl.signal.aborted) return;
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          await opts.putChunk(task.index, dataB64, task.length, internalCtrl.signal);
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
          const delayMs = computeChunkRetryBackoffMs(attempt, baseDelayMs, maxDelayMs);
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
      completedBytes = Math.min(totalBytes, completedBytes + task.length);
      const nextPct = Math.max(
        lastReportedPct,
        Math.min(
          MOBILE_UPLOAD_INFLIGHT_MAX_PCT,
          Math.round((completedBytes / Math.max(1, totalBytes)) * MOBILE_UPLOAD_COMPLETE_PCT),
        ),
      );
      lastReportedPct = nextPct;
      opts.onProgress?.(completedBytes, totalBytes, nextPct);
    }
  };

  try {
    const workerCount = Math.min(concurrency, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (fatalError !== null) throw fatalError;
    if (internalCtrl.signal.aborted) {
      throw internalCtrl.signal.reason ?? new MobileUploadCancelledError();
    }
    return { chunksUploaded: tasks.length, peakInFlight, retries };
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function waitForDirectEndpoint(
  deviceId: string,
  deps: MobileLargeUploadDeps,
  signal?: AbortSignal,
): Promise<{ addr: string; port: number } | null> {
  if (!deps.getDirectEndpoint) return null;
  const immediate = deps.getDirectEndpoint(deviceId);
  if (immediate && immediate.port > 0) return immediate;
  deps.ensureDirectLink?.(deviceId);
  const waitMs = deps.directWaitMs ?? MOBILE_UPLOAD_DIRECT_LINK_WAIT_MS;
  if (waitMs <= 0) return null;
  const sleep = deps.sleep ?? defaultMobileUploadSleep;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new MobileUploadCancelledError();
    const step = Math.min(MOBILE_UPLOAD_DIRECT_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now()));
    await sleep(step, signal);
    const ep = deps.getDirectEndpoint(deviceId);
    if (ep && ep.port > 0) return ep;
  }
  return null;
}

export interface MobileAttachmentBatchItem {
  index: number;
  bytes: number;
  hasInlineData: boolean;
}

export interface MobileUploadPlan {
  /** Indices that fit in a single `terminal.put` call (preserving backward compatibility with older hostd). */
  inlineBatchIndices: number[];
  /** Indices that must use P1 chunked/direct upload (`> 5 MiB`, missing inline data, or exceeding 5 MiB total). */
  chunkedIndices: number[];
}

/**
 * Partitions attachments between fast single-call `terminal.put` and P1 chunked/direct streaming.
 * When all attachments fit inside `PUT_LIMITS` and carry inline data, zero extra RPCs are used;
 * large or overflow files seamlessly route to `terminal.putBegin` -> direct HTTP / `terminal.putChunk` -> `terminal.putFinish`.
 */
export function planMobileAttachmentUpload(items: readonly MobileAttachmentBatchItem[]): MobileUploadPlan {
  const inlineBatchIndices: number[] = [];
  const chunkedIndices: number[] = [];
  let inlineTotal = 0;

  for (const item of items) {
    const fitsInline =
      item.hasInlineData &&
      item.bytes > 0 &&
      item.bytes <= MOBILE_UPLOAD_INLINE_FILE_BYTES &&
      inlineBatchIndices.length < PUT_LIMITS.files &&
      inlineTotal + item.bytes <= MOBILE_UPLOAD_INLINE_TOTAL_BYTES;
    if (fitsInline) {
      inlineBatchIndices.push(item.index);
      inlineTotal += item.bytes;
    } else {
      chunkedIndices.push(item.index);
    }
  }
  return { inlineBatchIndices, chunkedIndices };
}

/**
 * Uploads one file using the hostd large-file protocol (`putBegin` -> Direct HTTP / `putChunk` -> `putFinish`),
 * guaranteeing `terminal.putAbort` cleanup on any error or cancellation.
 */
export async function uploadMobileLargeFile(
  deviceId: string,
  agentKey: string,
  file: MobileLargeFileSource,
  deps: MobileLargeUploadDeps,
  onProgress?: (progress: MobileUploadProgress) => void,
  signal?: AbortSignal,
): Promise<{ path: string; mode: MobileUploadMode; retries: number }> {
  if (signal?.aborted) throw new MobileUploadCancelledError();
  if (!Number.isFinite(file.bytes) || file.bytes <= 0) {
    throw new Error("不支持上传空文件（0 B）");
  }
  if (file.bytes > MOBILE_UPLOAD_MAX_FILE_BYTES) {
    throw new Error(`单个文件不能超过 ${Math.floor(MOBILE_UPLOAD_MAX_FILE_BYTES / (1024 * 1024))} MB`);
  }

  const startedAt = Date.now();
  const traceId = createFileTraceId("up");
  const cleanMime = sanitizeUploadMime(file.mime);
  const fileName = file.name.trim() || "file";
  const hasLanStart = Boolean(deps.getDirectEndpoint?.(deviceId));
  const hasRtcStart = Boolean(deps.hasDirectRtc?.(deviceId));
  const hasDirectStart = hasLanStart || hasRtcStart;
  let activeRoute: FileTransferRoute = hasLanStart ? "http-p2p" : hasRtcStart ? "webrtc" : "relay-rpc";
  let uploadedBytes = 0;
  let lastPct = 0;
  let retries = 0;

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const clearStall = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStall = () => {
    clearStall();
    stallTimer = setTimeout(() => {
      deps.log?.(
        "warn",
        "files.upload.stall",
        "mobile large file upload stalled",
        buildFileUploadStallData({
          traceId,
          ext: fileName,
          route: activeRoute,
          ms: Date.now() - startedAt,
          bytes: uploadedBytes,
          totalBytes: file.bytes,
        }),
      );
    }, deps.stallWarnMs ?? FILE_UPLOAD_STALL_WARN_MS);
    (stallTimer as { unref?: () => void }).unref?.();
  };

  const emitProgress = (bytesSent: number, pctRaw: number, mode: MobileUploadMode) => {
    const boundedPct = Math.max(lastPct, Math.min(MOBILE_UPLOAD_INFLIGHT_MAX_PCT, Math.round(pctRaw)));
    lastPct = boundedPct;
    uploadedBytes = Math.max(uploadedBytes, Math.min(file.bytes, Math.floor(bytesSent)));
    armStall();
    onProgress?.({ pct: boundedPct, uploadedBytes, totalBytes: file.bytes, mode });
  };

  deps.log?.(
    "info",
    "files.upload.start",
    "mobile large file upload start",
    buildFileUploadStartData({
      traceId,
      ext: fileName,
      bytes: file.bytes,
      isLocal: false,
      hasDirect: hasDirectStart,
    }),
  );
  armStall();

  let begin: { uploadId: string; chunkBytes: number; directToken?: string };
  try {
    begin = (await deps.rpcCall(
      deviceId,
      "terminal.putBegin",
      {
        agent: agentKey,
        name: fileName,
        mime: cleanMime,
        totalBytes: file.bytes,
      },
      MOBILE_UPLOAD_BEGIN_TIMEOUT_MS,
    )) as { uploadId: string; chunkBytes: number; directToken?: string };
  } catch (err) {
    clearStall();
    deps.log?.(
      "error",
      "files.upload.error",
      "mobile large file putBegin failed",
      buildFileUploadErrorData({
        traceId,
        ext: fileName,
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
  let activeMode: MobileUploadMode = "relay";

  try {
    if (signal?.aborted) throw new MobileUploadCancelledError();

    if (begin.directToken && deps.directUpload && file.uri) {
      const ep = await waitForDirectEndpoint(deviceId, deps, signal);
      if (ep && ep.port > 0) {
        if (signal?.aborted) throw new MobileUploadCancelledError();
        const url = buildMobileDirectPutUrl(ep.addr, ep.port, begin.directToken);
        activeRoute = "http-p2p";
        activeMode = "direct";
        emitProgress(0, 0, "direct");
        const directRes = await deps.directUpload(
          url,
          file,
          begin.uploadId,
          (sent, total) => {
            const denom = Math.max(1, total || file.bytes);
            emitProgress(sent, (sent / denom) * MOBILE_UPLOAD_COMPLETE_PCT, "direct");
          },
          signal,
        );
        if (signal?.aborted) throw new MobileUploadCancelledError();
        if (directRes.ok && directRes.receivedBytes === file.bytes) {
          uploadedDirect = true;
        } else {
          const fallbackReason = !directRes.ok
            ? directRes.error || `http_${directRes.status}`
            : { code: "direct_byte_mismatch" };
          deps.log?.(
            "warn",
            "files.upload.fallback",
            "mobile upload fallback http-p2p -> relay-rpc",
            buildFileUploadFallbackData({
              traceId,
              ext: fileName,
              fromRoute: "http-p2p",
              toRoute: "relay-rpc",
              ms: Date.now() - startedAt,
              reason: fallbackReason,
              bytes: file.bytes,
            }),
          );
        }
      }
    }

    if (!uploadedDirect && begin.directToken && deps.rtcPutFile && (!deps.hasDirectRtc || deps.hasDirectRtc(deviceId))) {
      if (signal?.aborted) throw new MobileUploadCancelledError();
      activeRoute = "webrtc";
      activeMode = "direct";
      emitProgress(0, 0, "direct");
      const rtcOk = await deps
        .rtcPutFile(
          deviceId,
          begin.directToken,
          file,
          (sent, total) => {
            const denom = Math.max(1, total || file.bytes);
            emitProgress(sent, (sent / denom) * MOBILE_UPLOAD_COMPLETE_PCT, "direct");
          },
          signal,
        )
        .catch(() => false);
      if (signal?.aborted) throw new MobileUploadCancelledError();
      if (rtcOk) {
        uploadedDirect = true;
      } else {
        deps.log?.(
          "warn",
          "files.upload.fallback",
          "mobile upload fallback webrtc -> relay-rpc",
          buildFileUploadFallbackData({
            traceId,
            ext: fileName,
            fromRoute: "webrtc",
            toRoute: "relay-rpc",
            ms: Date.now() - startedAt,
            reason: { code: "webrtc_put_failed" },
            bytes: file.bytes,
          }),
        );
      }
    }

    if (!uploadedDirect) {
      activeRoute = "relay-rpc";
      activeMode = "relay";
      const chunkBytes = Math.max(
        MOBILE_UPLOAD_MIN_CHUNK_BYTES,
        begin.chunkBytes || MOBILE_UPLOAD_DEFAULT_CHUNK_BYTES,
      );
      const stats = await uploadMobileChunksConcurrent({
        totalBytes: file.bytes,
        chunkBytes,
        concurrency: deps.concurrency ?? MOBILE_UPLOAD_CONCURRENCY,
        maxRetries: deps.maxRetries ?? MOBILE_UPLOAD_CHUNK_MAX_RETRIES,
        baseRetryDelayMs: deps.baseRetryDelayMs ?? MOBILE_UPLOAD_RETRY_BASE_DELAY_MS,
        maxRetryDelayMs: deps.maxRetryDelayMs ?? MOBILE_UPLOAD_RETRY_MAX_DELAY_MS,
        signal,
        sleep: deps.sleep,
        readChunkBase64: (offset, length) => deps.readChunkBase64(file, offset, length),
        putChunk: async (index, dataB64) => {
          await deps.rpcCall(
            deviceId,
            "terminal.putChunk",
            { uploadId: begin.uploadId, index, data: dataB64 },
            MOBILE_UPLOAD_CHUNK_TIMEOUT_MS,
          );
        },
        onProgress: (completedBytes, _total, pct) => {
          emitProgress(completedBytes, pct, "relay");
        },
      });
      retries = stats.retries;
    }

    if (signal?.aborted) throw new MobileUploadCancelledError();

    const fin = (await deps.rpcCall(
      deviceId,
      "terminal.putFinish",
      { uploadId: begin.uploadId },
      MOBILE_UPLOAD_FINISH_TIMEOUT_MS,
    )) as { path?: string } | null;
    if (!fin?.path) {
      throw new Error("电脑端未返回有效落盘路径");
    }

    onProgress?.({
      pct: MOBILE_UPLOAD_COMPLETE_PCT,
      uploadedBytes: file.bytes,
      totalBytes: file.bytes,
      mode: activeMode,
    });
    deps.log?.(
      "info",
      "files.upload.done",
      "mobile large file upload done",
      buildFileUploadDoneData({
        traceId,
        ext: fileName,
        route: activeRoute,
        bytes: file.bytes,
        totalMs: Date.now() - startedAt,
        retries,
      }),
    );
    return { path: fin.path, mode: activeMode, retries };
  } catch (err) {
    deps.log?.(
      "error",
      "files.upload.error",
      "mobile large file upload failed",
      buildFileUploadErrorData({
        traceId,
        ext: fileName,
        route: activeRoute,
        ms: Date.now() - startedAt,
        error: err,
        bytes: uploadedBytes || file.bytes,
        retries,
      }),
    );
    await deps.rpcCall(deviceId, "terminal.putAbort", { uploadId: begin.uploadId }).catch(() => {});
    throw err;
  } finally {
    clearStall();
  }
}
