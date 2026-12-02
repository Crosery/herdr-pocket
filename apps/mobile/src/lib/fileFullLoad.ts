import type { RpcResult } from "@herdr-pocket/protocol";

export const FILE_FULL_LOAD_CHUNK_BYTES = 1024 * 1024;
export const FILE_FULL_LOAD_MAX_BYTES = 16 * 1024 * 1024;

export type FileReadSlice = RpcResult<"files.read">;

export interface FileFullLoadProgress {
  loadedBytes: number;
  totalBytes: number;
  chunksLoaded: number;
}

export interface FileFullLoadOptions {
  chunkBytes?: number;
  maxTotalBytes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: FileFullLoadProgress) => void;
}

export interface FileFullLoadResult {
  slice: FileReadSlice;
  text: string;
  complete: boolean;
  cappedBySafetyCeiling: boolean;
  stalled: boolean;
  chunksLoaded: number;
  loadedBytes: number;
  partialError?: Error;
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

export async function loadFileFull(
  readSlice: (req: { offset: number; maxBytes: number }) => Promise<FileReadSlice>,
  options?: FileFullLoadOptions,
): Promise<FileFullLoadResult> {
  const chunkBytes = Math.max(4, Math.floor(options?.chunkBytes ?? FILE_FULL_LOAD_CHUNK_BYTES));
  const maxTotalBytes = Math.max(4, Math.floor(options?.maxTotalBytes ?? FILE_FULL_LOAD_MAX_BYTES));
  const signal = options?.signal;
  const onProgress = options?.onProgress;

  if (signal?.aborted) {
    throw makeAbortError();
  }

  let firstSlice: FileReadSlice | null = null;
  const parts: string[] = [];
  let cursor = 0;
  let loadedBytes = 0;
  let chunksLoaded = 0;

  while (true) {
    if (signal?.aborted) {
      throw makeAbortError();
    }

    const remaining = maxTotalBytes - loadedBytes;
    if (firstSlice && remaining < 4) {
      const text = parts.join("");
      return {
        slice: {
          ...firstSlice,
          offset: 0,
          bytes: loadedBytes,
          truncated: true,
          text,
        },
        text,
        complete: false,
        cappedBySafetyCeiling: true,
        stalled: false,
        chunksLoaded,
        loadedBytes,
      };
    }

    const reqMaxBytes = Math.min(chunkBytes, Math.max(4, remaining));

    let res: FileReadSlice;
    try {
      res = await readSlice({ offset: cursor, maxBytes: reqMaxBytes });
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw makeAbortError();
      }
      if (!firstSlice) {
        throw err;
      }
      const text = parts.join("");
      const partialError = err instanceof Error ? err : new Error(String(err));
      return {
        slice: {
          ...firstSlice,
          offset: 0,
          bytes: loadedBytes,
          truncated: true,
          text,
        },
        text,
        complete: false,
        cappedBySafetyCeiling: false,
        stalled: false,
        chunksLoaded,
        loadedBytes,
        partialError,
      };
    }

    if (signal?.aborted) {
      throw makeAbortError();
    }

    if (!firstSlice && res.binary) {
      const binText = res.text ?? "";
      return {
        slice: res,
        text: binText,
        complete: !res.truncated,
        cappedBySafetyCeiling: false,
        stalled: false,
        chunksLoaded: 1,
        loadedBytes: res.bytes ?? 0,
      };
    }

    if (!firstSlice) {
      firstSlice = res;
    }

    const nextCursor = res.offset + res.bytes;
    const eofBySize = res.size > 0 && nextCursor >= res.size;
    const reachedEof = !res.truncated || eofBySize;

    const noProgress = res.bytes <= 0 || nextCursor <= cursor;
    if (noProgress) {
      if (!reachedEof) {
        const text = parts.join("");
        return {
          slice: {
            ...firstSlice,
            offset: 0,
            bytes: loadedBytes,
            truncated: true,
            text,
          },
          text,
          complete: false,
          cappedBySafetyCeiling: false,
          stalled: true,
          chunksLoaded,
          loadedBytes,
        };
      }
      if (chunksLoaded === 0) {
        parts.push(res.text ?? "");
        chunksLoaded = 1;
        onProgress?.({
          loadedBytes: 0,
          totalBytes: Math.max(res.size ?? 0, 0),
          chunksLoaded,
        });
      }
      const text = parts.join("");
      return {
        slice: {
          ...firstSlice,
          offset: 0,
          bytes: loadedBytes,
          truncated: false,
          text,
        },
        text,
        complete: true,
        cappedBySafetyCeiling: false,
        stalled: false,
        chunksLoaded,
        loadedBytes,
      };
    }

    parts.push(res.text ?? "");
    cursor = nextCursor;
    loadedBytes = nextCursor;
    chunksLoaded += 1;

    onProgress?.({
      loadedBytes,
      totalBytes: Math.max(res.size ?? 0, loadedBytes),
      chunksLoaded,
    });

    if (reachedEof) {
      const text = parts.join("");
      return {
        slice: {
          ...firstSlice,
          offset: 0,
          bytes: loadedBytes,
          truncated: false,
          text,
        },
        text,
        complete: true,
        cappedBySafetyCeiling: false,
        stalled: false,
        chunksLoaded,
        loadedBytes,
      };
    }

    if (loadedBytes >= maxTotalBytes) {
      const text = parts.join("");
      return {
        slice: {
          ...firstSlice,
          offset: 0,
          bytes: loadedBytes,
          truncated: true,
          text,
        },
        text,
        complete: false,
        cappedBySafetyCeiling: true,
        stalled: false,
        chunksLoaded,
        loadedBytes,
      };
    }
  }
}
