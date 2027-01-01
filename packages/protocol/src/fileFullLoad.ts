import type { FileReadRpc } from "./fileReadContract.ts";

export const FILE_FULL_LOAD_CHUNK_BYTES = 1024 * 1024;

export type FileReadSlice = FileReadRpc["result"];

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

/** Both clients follow the same byte cursor; only their memory budgets differ. */
export function createFileFullLoader(defaultMaxBytes: number) {
  return async function loadFileFull(
    readSlice: (req: { offset: number; maxBytes: number }) => Promise<FileReadSlice>,
    options?: FileFullLoadOptions
  ): Promise<FileFullLoadResult> {
    const chunkBytes = Math.max(4, Math.floor(options?.chunkBytes ?? FILE_FULL_LOAD_CHUNK_BYTES));
    const cap = Math.max(4, Math.floor(options?.maxTotalBytes ?? defaultMaxBytes));
    const { signal, onProgress } = options ?? {};
    const parts: string[] = [];
    let first: FileReadSlice | undefined;
    let loadedBytes = 0;
    let chunksLoaded = 0;

    function finish(slice: FileReadSlice, reason: "eof" | "cap" | "stall" | Error): FileFullLoadResult {
      const text = parts.join("");
      return {
        slice: { ...slice, offset: 0, text, bytes: loadedBytes, truncated: reason !== "eof" },
        text,
        complete: reason === "eof",
        cappedBySafetyCeiling: reason === "cap",
        stalled: reason === "stall",
        chunksLoaded,
        loadedBytes,
        ...(reason instanceof Error && { partialError: reason }),
      };
    }

    for (;;) {
      if (signal?.aborted) throw makeAbortError();
      const remaining = cap - loadedBytes;
      if (first && remaining < 4) return finish(first, "cap");
      let res: FileReadSlice;
      try {
        res = await readSlice({ offset: loadedBytes, maxBytes: Math.min(chunkBytes, Math.max(4, remaining)) });
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw makeAbortError();
        if (!first) throw err;
        return finish(first, err instanceof Error ? err : new Error(String(err)));
      }
      if (signal?.aborted) throw makeAbortError();
      if (!first && res.binary) {
        return {
          slice: res,
          text: res.text ?? "",
          complete: !res.truncated,
          cappedBySafetyCeiling: false,
          stalled: false,
          chunksLoaded: 1,
          loadedBytes: res.bytes ?? 0,
        };
      }
      first ??= res;
      const next = res.offset + res.bytes;
      const eof = !res.truncated || (res.size > 0 && next >= res.size);
      if (res.bytes <= 0 || next <= loadedBytes) {
        if (!eof) return finish(first, "stall");
        if (chunksLoaded > 0) return finish(first, "eof");
      } else {
        loadedBytes = next;
      }
      parts.push(res.text ?? "");
      chunksLoaded++;
      onProgress?.({ loadedBytes, totalBytes: Math.max(res.size ?? 0, loadedBytes), chunksLoaded });
      if (eof) return finish(first, "eof");
    }
  };
}
