import { decodeBase64Fast } from "./filePreview";

/** Initial chunk size (1 MiB) requested over `files.readChunk`. */
export const CHUNK_FETCH_INITIAL_BYTES = 1024 * 1024;
/** Ordered chunk-size downgrade ladder when Relay/proxy rejects or times out large chunks (1 MiB -> 256 KiB -> 64 KiB). */
export const CHUNK_FETCH_DOWNGRADE_STEPS = [
  1024 * 1024,
  256 * 1024,
  64 * 1024,
] as const;
/** Default concurrent in-flight `files.readChunk` requests per file preview. */
export const CHUNK_FETCH_DEFAULT_CONCURRENCY = 4;
/** Max retry attempts per byte-range chunk before failing the download. */
export const CHUNK_FETCH_MAX_RETRIES_PER_CHUNK = 4;
/** Base exponential backoff delay (ms) between retries of a transient chunk failure. */
export const CHUNK_FETCH_BASE_RETRY_DELAY_MS = 120;
/** Maximum exponential backoff delay (ms) between chunk retries. */
export const CHUNK_FETCH_MAX_RETRY_DELAY_MS = 1_500;

export type ThumbnailFailureKind = "permanent" | "transient";

const ABS_OR_URI_PATH_RE = /^(?:\/|~\/|~|[A-Za-z]:[\\/]|file:\/\/)/i;

/**
 * Produces a collision-free thumbnail cache path key scoped by workspace `cwd` for relative
 * paths (e.g. `./cover.png` in `/repoA` vs `/repoB` on the same device), while preserving
 * absolute/URI paths unchanged so cross-view cache hits remain 0 ms.
 */
export function buildScopedThumbnailCachePath(path: string, cwd?: string): string {
  const cleanPath = path.trim();
  const cleanCwd = cwd?.trim().replace(/[\\/]+$/, "");
  if (!cleanCwd || ABS_OR_URI_PATH_RE.test(cleanPath)) {
    return cleanPath;
  }
  return `${cleanCwd}\u0001${cleanPath}`;
}

const PERMANENT_FILE_ERROR_CODES = new Set(["not_found", "forbidden", "bad_request"]);

/**
 * Classifies a thumbnail fetch failure into `"permanent"` (file truly missing/forbidden) vs
 * `"transient"` (network timeout, relay hiccup, host busy, offline, aborted).
 * Only `"permanent"` failures may blacklist a chat image from future loads.
 */
export function classifyThumbnailLoadFailure(err: unknown): ThumbnailFailureKind {
  if (!err || typeof err !== "object") return "transient";
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.trim().toLowerCase() : "";
  if (PERMANENT_FILE_ERROR_CODES.has(code)) return "permanent";
  const status = typeof rec.status === "number" ? rec.status : NaN;
  if (status === 404 || status === 403 || status === 410) return "permanent";
  const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
  if (
    msg.includes("enoent") ||
    msg.includes("没有这个文件") ||
    msg.includes("受保护的私有") ||
    msg.includes("禁止读取")
  ) {
    return "permanent";
  }
  return "transient";
}

const PREVIEW_MEDIA_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  opus: "audio/opus",
  weba: "audio/webm",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  caf: "audio/x-caf",
};

/** Resolves a valid preview MIME type from server metadata or file extension. */
export function inferPreviewMediaMimeFromPath(path: string, fallbackMime?: string): string | null {
  const cleanFallback = fallbackMime?.trim();
  if (cleanFallback && cleanFallback !== "application/octet-stream") {
    return cleanFallback;
  }
  const cleanPath = path.split(/[?#]/)[0] ?? path;
  const dot = cleanPath.lastIndexOf(".");
  if (dot < 0) return cleanFallback || null;
  const ext = cleanPath.slice(dot + 1).toLowerCase();
  if (Object.hasOwn(PREVIEW_MEDIA_MIME_BY_EXT, ext)) {
    return PREVIEW_MEDIA_MIME_BY_EXT[ext]!;
  }
  return cleanFallback || null;
}

function isPreviewableBlobMime(mime: string): boolean {
  return (
    mime.startsWith("image/") ||
    mime === "application/pdf" ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/")
  );
}

/**
 * Builds an Object URL for any previewable binary media (`image`, `video`, `audio`, `pdf`)
 * from either chunk-downloaded `rawBinaryBytes` OR inline base64 fallback.
 */
export function resolveMediaBlobUrlFromBytes(opts: {
  rawBinaryBytes: Uint8Array | null;
  path: string;
  mime?: string;
  isPdfExt: boolean;
  isImageExt: boolean;
  isAudioExt: boolean;
  isVideoExt: boolean;
  skipDirectStream: boolean;
  fallbackBase64?: string;
  createObjectURL?: (blob: Blob) => string;
}): string | null {
  const makeUrl =
    opts.createObjectURL ??
    (typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? (blob: Blob) => URL.createObjectURL(blob)
      : null);
  if (!makeUrl) return null;

  if (opts.rawBinaryBytes && (opts.isPdfExt || opts.isImageExt || opts.isAudioExt || opts.isVideoExt)) {
    const resolvedMime =
      inferPreviewMediaMimeFromPath(opts.path, opts.mime) ??
      (opts.isPdfExt
        ? "application/pdf"
        : opts.isImageExt
          ? "image/png"
          : opts.isVideoExt
            ? "video/mp4"
            : "audio/mpeg");
    const copy = opts.rawBinaryBytes.buffer.slice(
      opts.rawBinaryBytes.byteOffset,
      opts.rawBinaryBytes.byteOffset + opts.rawBinaryBytes.byteLength,
    ) as ArrayBuffer;
    return makeUrl(new Blob([copy], { type: resolvedMime }));
  }

  if (opts.skipDirectStream || !opts.fallbackBase64 || !opts.mime) return null;
  if (!isPreviewableBlobMime(opts.mime)) return null;
  try {
    const bytes = decodeBase64Fast(opts.fallbackBase64);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return makeUrl(new Blob([copy], { type: opts.mime }));
  } catch {
    return null;
  }
}

export interface ChunkFetchSlice {
  offset: number;
  bytes: number;
  size: number;
  mtime?: number;
  mime?: string;
  base64: string;
  eof: boolean;
}

export interface ConcurrentChunkFetchOptions {
  totalSize: number;
  maxTotalBytes?: number;
  concurrency?: number;
  initialChunkBytes?: number;
  maxRetriesPerChunk?: number;
  baseRetryDelayMs?: number;
  signal?: AbortSignal;
  decodeBase64?: (b64: string) => Uint8Array;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  readChunk: (offset: number, length: number) => Promise<ChunkFetchSlice>;
}

export interface ConcurrentChunkFetchResult {
  bytes: Uint8Array;
  size: number;
  mtime?: number;
  mime?: string;
  peakInFlight: number;
  retries: number;
  chunkDowngrades: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function shouldDowngradeChunkSize(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  const status = typeof rec.status === "number" ? rec.status : NaN;
  if (status === 403 || status === 413 || status === 429 || status === 504) return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  if (code === "timeout" || code === "payload_too_large" || code === "rate_limited") return true;
  const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
  return (
    msg.includes("403") ||
    msg.includes("413") ||
    msg.includes("timeout") ||
    msg.includes("超时") ||
    msg.includes("too large") ||
    msg.includes("过大")
  );
}

function isNonRetryableChunkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; status?: unknown; name?: unknown };
  if (rec.name === "AbortError") return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  return code === "not_found" || code === "bad_request" || code === "conflict";
}

function nextSmallerChunkSize(curLen: number): number | null {
  for (const step of CHUNK_FETCH_DOWNGRADE_STEPS) {
    if (step < curLen) return step;
  }
  return null;
}

interface RangeTask {
  offset: number;
  length: number;
  attempt: number;
}

/**
 * Concurrent sliding-window chunk downloader for `files.readChunk` with:
 * - bounded parallel worker pool (`concurrency`, default 4)
 * - adaptive chunk-size downgrade (`1 MiB -> 256 KiB -> 64 KiB`) on 403/timeout/oversized faults
 * - bounded exponential retry backoff on transient errors
 * - strict `mtime` + size + zero-hole byte-coverage integrity verification
 */
export async function fetchFileChunksConcurrent(
  opts: ConcurrentChunkFetchOptions,
): Promise<ConcurrentChunkFetchResult> {
  const totalSize = Math.floor(opts.totalSize);
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
    throw new Error("文件大小无效");
  }
  const targetSize =
    opts.maxTotalBytes !== undefined && opts.maxTotalBytes > 0
      ? Math.min(totalSize, Math.floor(opts.maxTotalBytes))
      : totalSize;
  if (targetSize === 0) {
    return {
      bytes: new Uint8Array(0),
      size: totalSize,
      peakInFlight: 0,
      retries: 0,
      chunkDowngrades: 0,
    };
  }

  const concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? CHUNK_FETCH_DEFAULT_CONCURRENCY)));
  const initialChunk = Math.max(
    4096,
    Math.min(CHUNK_FETCH_INITIAL_BYTES, Math.floor(opts.initialChunkBytes ?? CHUNK_FETCH_INITIAL_BYTES)),
  );
  const maxRetries = Math.max(0, Math.floor(opts.maxRetriesPerChunk ?? CHUNK_FETCH_MAX_RETRIES_PER_CHUNK));
  const baseDelay = Math.max(0, Math.floor(opts.baseRetryDelayMs ?? CHUNK_FETCH_BASE_RETRY_DELAY_MS));
  const decode = opts.decodeBase64 ?? decodeBase64Fast;
  const sleep = opts.sleep ?? defaultSleep;
  const signal = opts.signal;

  const output = new Uint8Array(targetSize);
  const written = new Uint8Array(targetSize); // exact 1-byte-per-byte zero-hole bitmap for integrity verification
  const queue: RangeTask[] = [];
  for (let off = 0; off < targetSize; off += initialChunk) {
    queue.push({ offset: off, length: Math.min(initialChunk, targetSize - off), attempt: 0 });
  }

  let loadedBytes = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let retries = 0;
  let chunkDowngrades = 0;
  let expectedMtime: number | undefined;
  let detectedMime: string | undefined;
  let fatalError: unknown = null;

  const checkAborted = () => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (fatalError !== null) {
      throw fatalError;
    }
  };

  const worker = async (): Promise<void> => {
    while (fatalError === null && !signal?.aborted) {
      const task = queue.shift();
      if (!task) return;

      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        checkAborted();
        const slice = await opts.readChunk(task.offset, task.length);
        checkAborted();

        if (slice.size !== totalSize) {
          const mutErr = Object.assign(new Error("文件在传输期间发生变化，请重试"), { code: "conflict" });
          throw mutErr;
        }
        if (slice.mtime !== undefined) {
          if (expectedMtime === undefined) expectedMtime = slice.mtime;
          else if (expectedMtime !== slice.mtime) {
            const mutErr = Object.assign(new Error("文件在传输期间被修改，请重试"), { code: "conflict" });
            throw mutErr;
          }
        }
        if (task.offset === 0 && slice.mime) {
          detectedMime = slice.mime;
        }
        if (slice.offset !== task.offset || slice.bytes <= 0) {
          throw new Error(`分片响应偏移异常（offset=${slice.offset}, want=${task.offset}, bytes=${slice.bytes}）`);
        }

        const decoded = decode(slice.base64);
        if (decoded.byteLength !== slice.bytes) {
          throw new Error(`分片解码长度不匹配（decoded=${decoded.byteLength}, declared=${slice.bytes}）`);
        }
        const copyLen = Math.min(decoded.byteLength, task.length);
        if (copyLen <= 0) {
          throw new Error("分片返回空数据");
        }
        output.set(decoded.subarray(0, copyLen), task.offset);
        for (let i = 0; i < copyLen; i += 1) {
          if (written[task.offset + i] === 0) {
            written[task.offset + i] = 1;
            loadedBytes += 1;
          }
        }
        opts.onProgress?.(loadedBytes, targetSize);

        // If server returned a shorter chunk than requested (partial read), enqueue the exact tail!
        if (copyLen < task.length) {
          queue.unshift({
            offset: task.offset + copyLen,
            length: task.length - copyLen,
            attempt: 0,
          });
        }
      } catch (err) {
        if (signal?.aborted) {
          fatalError = signal.reason ?? new DOMException("Aborted", "AbortError");
          return;
        }
        if (isNonRetryableChunkError(err) || task.attempt >= maxRetries) {
          fatalError = err;
          return;
        }
        retries += 1;
        const nextAttempt = task.attempt + 1;
        const smaller = shouldDowngradeChunkSize(err) ? nextSmallerChunkSize(task.length) : null;
        if (smaller !== null && smaller < task.length) {
          chunkDowngrades += 1;
          const subTasks: RangeTask[] = [];
          for (let subOff = task.offset; subOff < task.offset + task.length; subOff += smaller) {
            subTasks.push({
              offset: subOff,
              length: Math.min(smaller, task.offset + task.length - subOff),
              attempt: nextAttempt,
            });
          }
          queue.unshift(...subTasks);
        } else {
          queue.unshift({
            offset: task.offset,
            length: task.length,
            attempt: nextAttempt,
          });
        }
        const delayMs = Math.min(
          CHUNK_FETCH_MAX_RETRY_DELAY_MS,
          baseDelay * Math.pow(2, nextAttempt - 1),
        );
        try {
          await sleep(delayMs, signal);
        } catch (sleepErr) {
          fatalError = sleepErr;
          return;
        }
      } finally {
        inFlight -= 1;
      }
    }
  };

  const workerCount = Math.min(concurrency, queue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (fatalError !== null) {
    throw fatalError;
  }
  if (loadedBytes !== targetSize) {
    throw new Error(`文件分片校验失败：存在空洞（${loadedBytes}/${targetSize} bytes）`);
  }
  for (let i = 0; i < targetSize; i += 1) {
    if (written[i] !== 1) {
      throw new Error(`文件分片存在未填充字节（offset=${i}）`);
    }
  }

  return {
    bytes: output,
    size: totalSize,
    ...(expectedMtime !== undefined ? { mtime: expectedMtime } : {}),
    ...(detectedMime ? { mime: detectedMime } : {}),
    peakInFlight,
    retries,
    chunkDowngrades,
  };
}
