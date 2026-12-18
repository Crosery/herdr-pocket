/**
 * Concurrent, resilient chunk downloader and thumbnail failure classifier for Mobile binary previews.
 * Replaces serial single-chunk `while` loops with sliding-window concurrency, adaptive chunk-size
 * downgrade (`256 KiB -> 128 KiB -> 64 KiB`), exponential retry backoff, and zero-hole verification.
 */

export const MOBILE_CHUNK_FETCH_CONCURRENCY = 4;
export const MOBILE_CHUNK_DOWNGRADE_STEPS = [256 * 1024, 128 * 1024, 64 * 1024] as const;
export const MOBILE_CHUNK_MAX_RETRIES = 4;
export const MOBILE_CHUNK_BASE_RETRY_DELAY_MS = 120;
export const MOBILE_CHUNK_MAX_RETRY_DELAY_MS = 1_500;

export type MobileThumbnailFailureKind = "permanent" | "transient";

const PERMANENT_CODES = new Set(["not_found", "forbidden", "bad_request"]);

/**
 * Distinguishes permanently missing/forbidden remote images from transient RPC timeouts/disconnects
 * so mobile chat thumbnails never vanish permanently after a brief network blip.
 */
export function classifyMobileThumbnailFailure(err: unknown): MobileThumbnailFailureKind {
  if (!err || typeof err !== "object") return "transient";
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.trim().toLowerCase() : "";
  if (PERMANENT_CODES.has(code)) return "permanent";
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

export interface MobileChunkSlice {
  offset: number;
  bytes: number;
  size: number;
  mtime?: number;
  base64: string;
  eof: boolean;
}

export interface MobileConcurrentChunkFetchOptions {
  totalSize: number;
  maxTotalBytes: number;
  initialChunkBytes: number;
  concurrency?: number;
  maxRetriesPerChunk?: number;
  baseRetryDelayMs?: number;
  signal?: AbortSignal;
  decodeBase64: (b64: string) => Uint8Array;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (progress: { loadedBytes: number; totalBytes: number; chunksLoaded: number }) => void;
  readChunk: (offset: number, length: number) => Promise<MobileChunkSlice>;
}

export interface MobileConcurrentChunkFetchResult {
  bytes: Uint8Array;
  loadedBytes: number;
  totalSize: number;
  chunksLoaded: number;
  peakInFlight: number;
  retries: number;
  chunkDowngrades: number;
}

function defaultMobileSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function shouldDowngrade(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  const status = typeof rec.status === "number" ? rec.status : NaN;
  if (status === 403 || status === 413 || status === 429 || status === 504) return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  if (code === "timeout" || code === "payload_too_large" || code === "rate_limited") return true;
  const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
  return msg.includes("403") || msg.includes("timeout") || msg.includes("超时");
}

function isNonRetryable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; name?: unknown };
  if (rec.name === "AbortError") return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  return code === "not_found" || code === "bad_request" || code === "conflict";
}

function nextStepDown(curLen: number): number | null {
  for (const step of MOBILE_CHUNK_DOWNGRADE_STEPS) {
    if (step < curLen) return step;
  }
  return null;
}

export async function fetchMobileFileChunksConcurrent(
  opts: MobileConcurrentChunkFetchOptions,
): Promise<MobileConcurrentChunkFetchResult> {
  const totalSize = Math.max(0, Math.floor(opts.totalSize));
  const targetSize = Math.min(totalSize, Math.max(0, Math.floor(opts.maxTotalBytes)));
  if (targetSize === 0) {
    return {
      bytes: new Uint8Array(0),
      loadedBytes: 0,
      totalSize,
      chunksLoaded: 0,
      peakInFlight: 0,
      retries: 0,
      chunkDowngrades: 0,
    };
  }

  const concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? MOBILE_CHUNK_FETCH_CONCURRENCY)));
  const initialChunk = Math.max(4096, Math.floor(opts.initialChunkBytes));
  const maxRetries = Math.max(0, Math.floor(opts.maxRetriesPerChunk ?? MOBILE_CHUNK_MAX_RETRIES));
  const baseDelay = Math.max(0, Math.floor(opts.baseRetryDelayMs ?? MOBILE_CHUNK_BASE_RETRY_DELAY_MS));
  const sleep = opts.sleep ?? defaultMobileSleep;
  const signal = opts.signal;

  const output = new Uint8Array(targetSize);
  const written = new Uint8Array(targetSize);
  const queue: Array<{ offset: number; length: number; attempt: number }> = [];
  for (let off = 0; off < targetSize; off += initialChunk) {
    queue.push({ offset: off, length: Math.min(initialChunk, targetSize - off), attempt: 0 });
  }

  let loadedBytes = 0;
  let chunksLoaded = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let retries = 0;
  let chunkDowngrades = 0;
  let expectedMtime: number | undefined;
  let fatalError: unknown = null;

  const worker = async (): Promise<void> => {
    while (fatalError === null && !signal?.aborted) {
      const task = queue.shift();
      if (!task) return;
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const c = await opts.readChunk(task.offset, task.length);
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        if (c.size !== totalSize) {
          throw Object.assign(new Error("文件大小已变化"), { code: "conflict" });
        }
        if (c.mtime !== undefined) {
          if (expectedMtime === undefined) expectedMtime = c.mtime;
          else if (expectedMtime !== c.mtime) {
            throw Object.assign(new Error("文件已变化"), { code: "conflict" });
          }
        }
        if (!c.bytes || !c.base64 || c.offset !== task.offset) {
          throw new Error("分片响应异常");
        }
        const decoded = opts.decodeBase64(c.base64);
        if (decoded.byteLength !== c.bytes) {
          throw new Error("分片字节长度不匹配");
        }
        const copyLen = Math.min(decoded.byteLength, task.length);
        output.set(decoded.subarray(0, copyLen), task.offset);
        for (let i = 0; i < copyLen; i += 1) {
          if (written[task.offset + i] === 0) {
            written[task.offset + i] = 1;
            loadedBytes += 1;
          }
        }
        chunksLoaded += 1;
        opts.onProgress?.({ loadedBytes, totalBytes: targetSize, chunksLoaded });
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
        if (isNonRetryable(err) || task.attempt >= maxRetries) {
          fatalError = err;
          return;
        }
        retries += 1;
        const nextAttempt = task.attempt + 1;
        const smaller = shouldDowngrade(err) ? nextStepDown(task.length) : null;
        if (smaller !== null && smaller < task.length) {
          chunkDowngrades += 1;
          const subs: Array<{ offset: number; length: number; attempt: number }> = [];
          for (let subOff = task.offset; subOff < task.offset + task.length; subOff += smaller) {
            subs.push({
              offset: subOff,
              length: Math.min(smaller, task.offset + task.length - subOff),
              attempt: nextAttempt,
            });
          }
          queue.unshift(...subs);
        } else {
          queue.unshift({ offset: task.offset, length: task.length, attempt: nextAttempt });
        }
        const delayMs = Math.min(MOBILE_CHUNK_MAX_RETRY_DELAY_MS, baseDelay * Math.pow(2, nextAttempt - 1));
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

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));

  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  if (fatalError !== null) throw fatalError;
  if (loadedBytes !== targetSize) {
    throw new Error(`移动端文件分片存在空洞（${loadedBytes}/${targetSize}）`);
  }
  return {
    bytes: output,
    loadedBytes,
    totalSize,
    chunksLoaded,
    peakInFlight,
    retries,
    chunkDowngrades,
  };
}
