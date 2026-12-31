/**
 * Default Relay-to-Host Binary File Stream Adapter for `/v1/files-fast/stream`.
 *
 * Bridges `/v1/files-fast/stream` directly to the connected Host daemon's `files.readChunk`
 * RPC so production Relays stream real host files (`200`, `206 Partial Content`, `304`)
 * without returning `501 unsupported`.
 */
import { createHash } from "node:crypto";
import type { RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import type { BinaryStreamSource } from "./fileRelayFast.ts";

/** Initial prefetch & default chunk block size (256 KiB), aligned with `portalStream.ts`. */
export const FAST_FILE_HOST_CHUNK_BYTES = 256 * 1024;
/** Per-chunk RPC timeout when reading host file blocks (20 seconds). */
export const FAST_FILE_HOST_CHUNK_TIMEOUT_MS = 20_000;

export class FastFileStreamError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "FastFileStreamError";
    this.status = status;
    this.code = code;
  }
}

export type HostRpcCaller = <M extends RpcMethod>(
  to: string,
  method: M,
  params: RpcParams<M>,
  timeoutMs?: number,
) => Promise<RpcResult<M>>;

function mapHostChunkError(err: unknown): FastFileStreamError {
  if (err instanceof FastFileStreamError) return err;
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code.toLowerCase() : "";
  const msg = typeof e?.message === "string" ? e.message : "host file read failed";
  const lower = msg.toLowerCase();
  if (code === "offline" || code === "timeout" || lower.includes("offline") || lower.includes("timed out")) {
    return new FastFileStreamError(503, "host_offline", msg);
  }
  if (code === "not_found" || lower.includes("enoent") || lower.includes("not found")) {
    return new FastFileStreamError(404, "not_found", msg);
  }
  if (code === "forbidden" || code === "denied" || lower.includes("outside") || lower.includes("denied")) {
    return new FastFileStreamError(403, "forbidden", msg);
  }
  if (code === "bad_request" || code === "too_large" || lower.includes("directory") || lower.includes("invalid")) {
    return new FastFileStreamError(400, "bad_request", msg);
  }
  return new FastFileStreamError(502, "host_read_failed", msg);
}

function buildHostChunkEtag(path: string, size: number, mtime: number): string {
  const hash = createHash("sha256").update(`${path}\0${size}\0${mtime}`).digest("base64url").slice(0, 16);
  return `W/"hc-${size}-${mtime}-${hash}"`;
}

/**
 * Opens a `BinaryStreamSource` backed by the target host's `files.readChunk` RPC.
 * Prefetches the first block once to learn exact size, mtime, mime, and ETag while avoiding
 * an extra round-trip for small files or sequential `offset === 0` streams.
 */
export async function createHostChunkBinaryStreamSource(
  callHost: HostRpcCaller,
  params: {
    readonly deviceId: string;
    readonly path: string;
    readonly agent?: string;
    readonly cwd?: string;
  },
): Promise<BinaryStreamSource> {
  const baseRpc = {
    ...(params.agent ? { agent: params.agent } : {}),
    path: params.path,
    ...(params.cwd ? { cwd: params.cwd } : {}),
  };

  let firstChunk: RpcResult<"files.readChunk">;
  try {
    firstChunk = await callHost(
      params.deviceId,
      "files.readChunk",
      { ...baseRpc, offset: 0, length: FAST_FILE_HOST_CHUNK_BYTES },
      FAST_FILE_HOST_CHUNK_TIMEOUT_MS,
    );
  } catch (err) {
    throw mapHostChunkError(err);
  }

  const totalSize = Math.max(0, Number(firstChunk.size) || 0);
  const mtime = Number(firstChunk.mtime) || 0;
  const contentType =
    typeof firstChunk.mime === "string" && firstChunk.mime.trim()
      ? firstChunk.mime.trim()
      : "application/octet-stream";
  const initialBuf = Buffer.from(firstChunk.base64 ?? "", "base64");
  const etag = buildHostChunkEtag(params.path, totalSize, mtime);

  return {
    totalSize,
    etag,
    contentType,
    chunkSize: FAST_FILE_HOST_CHUNK_BYTES,
    async readChunk(offset: number, length: number): Promise<Uint8Array> {
      if (offset < 0 || length <= 0 || offset >= totalSize) return new Uint8Array(0);
      const boundedLen = Math.min(length, totalSize - offset);
      if (offset + boundedLen <= initialBuf.byteLength) {
        return initialBuf.subarray(offset, offset + boundedLen);
      }
      let next: RpcResult<"files.readChunk">;
      try {
        next = await callHost(
          params.deviceId,
          "files.readChunk",
          { ...baseRpc, offset, length: boundedLen },
          FAST_FILE_HOST_CHUNK_TIMEOUT_MS,
        );
      } catch (err) {
        throw mapHostChunkError(err);
      }
      if (Number(next.size) !== totalSize || (mtime > 0 && Number(next.mtime) !== mtime)) {
        throw new FastFileStreamError(409, "file_modified", "file changed on host during stream");
      }
      const decoded = Buffer.from(next.base64 ?? "", "base64");
      return decoded.byteLength > boundedLen ? decoded.subarray(0, boundedLen) : decoded;
    },
  };
}
