/**
 * High-level Mobile WebRTC (`hp-get`) + Relay fallback download orchestrators for
 * `MobileFileViewer` and `videoAttachments`.
 *
 * Streams audio/video/external binaries directly over WebRTC DataChannels into native
 * `MediaCache` with O(1) JS memory, and hydrates in-app binary previews (`<= 16 MiB`)
 * directly over `hp-get` before seamlessly falling back to concurrent `files.readChunk` RPCs.
 */
import { bytesToBase64 } from "./filePreview.ts";
import { fetchMobileFileChunksConcurrent, type MobileChunkSlice, type MobileConcurrentChunkFetchOptions, type MobileConcurrentChunkFetchResult } from "./chunkedBinaryFetch.ts";
import type {
  MobileRtcGetFileOptions,
  MobileRtcGetFileRequest,
  MobileRtcGetFileResult,
} from "./mobileRtcFileTransfer.ts";
import {
  fetchMobileMediaViaRelayChunks,
  MOBILE_RELAY_MEDIA_MAX_BYTES,
  type MobileRelayMediaProgress,
  type MobileRelayReadChunkResult,
} from "./videoAttachments.ts";

export interface MobileRtcMediaTicket {
  token: string;
  entryPath?: string;
  mime?: string;
  size?: number;
}

/**
 * Streams a remote file over WebRTC (`hp-get`) directly into native `MediaCache` with O(1) JS RAM.
 * Returns `null` when WebRTC is unavailable or fails so callers fall back cleanly to Relay chunks.
 */
export async function tryMobileRtcDownloadToMediaCache(opts: {
  ticket: MobileRtcMediaTicket | null | undefined;
  maxBytes: number;
  expectedSize?: number;
  signal?: AbortSignal;
  rtcGetFile: (
    req: MobileRtcGetFileRequest,
    getOpts: MobileRtcGetFileOptions,
  ) => Promise<MobileRtcGetFileResult | null>;
  writeChunk: (offset: number, base64: string, truncate: boolean) => Promise<void>;
  commitFile: (expectedSize: number) => Promise<string>;
  onProgress?: (progress: MobileRelayMediaProgress) => void;
}): Promise<{ cachedName: string; size: number; mime: string } | null> {
  if (!opts.ticket?.token || opts.signal?.aborted) return null;
  if (opts.expectedSize !== undefined && opts.expectedSize > opts.maxBytes) return null;
  let chunksLoaded = 0;
  let wroteFirst = false;

  const res = await opts.rtcGetFile(
    {
      token: opts.ticket.token,
      ...(opts.ticket.entryPath ? { path: opts.ticket.entryPath } : {}),
    },
    {
      signal: opts.signal,
      maxBufferBytes: opts.maxBytes,
      onChunk: async (offset, bytes, rawBase64) => {
        if (offset + bytes.byteLength > opts.maxBytes) {
          throw new Error("media cache ceiling exceeded");
        }
        const b64 = rawBase64 !== undefined ? rawBase64 : bytesToBase64(bytes);
        const truncate = !wroteFirst;
        wroteFirst = true;
        chunksLoaded += 1;
        await opts.writeChunk(offset, b64, truncate);
      },
      onProgress: (loadedBytes, totalBytes) => {
        opts.onProgress?.({ loadedBytes, totalBytes: totalBytes || opts.expectedSize || loadedBytes, chunksLoaded });
      },
    },
  );
  if (!res || opts.signal?.aborted) return null;
  const finalSize = res.loadedBytes;
  if (finalSize > opts.maxBytes) return null;
  if (finalSize === 0 && !wroteFirst) {
    await opts.writeChunk(0, "", true);
  }
  const cachedName = await opts.commitFile(finalSize);
  return {
    cachedName,
    size: finalSize,
    mime: res.mime || opts.ticket.mime || "application/octet-stream",
  };
}

/**
 * Hydrates a binary preview (`<= maxTotalBytes`) via WebRTC `hp-get` when available,
 * seamlessly falling back to concurrent `files.readChunk` RPCs on older binaries or failure.
 */
export async function downloadMobileBinaryPreviewWithRtcOrRelay(opts: {
  totalSize: number;
  maxTotalBytes: number;
  initialChunkBytes: number;
  signal?: AbortSignal;
  decodeBase64: (b64: string) => Uint8Array;
  onProgress?: (progress: { loadedBytes: number; totalBytes: number; chunksLoaded: number }) => void;
  hasDirectRtc: boolean;
  getTicket: () => Promise<MobileRtcMediaTicket | null>;
  rtcGetFile: (
    req: MobileRtcGetFileRequest,
    getOpts: MobileRtcGetFileOptions,
  ) => Promise<MobileRtcGetFileResult | null>;
  readChunk: (offset: number, length: number) => Promise<MobileChunkSlice>;
  fetchChunksFallback?: (o: MobileConcurrentChunkFetchOptions) => Promise<MobileConcurrentChunkFetchResult>;
}): Promise<{ bytes: Uint8Array; loadedBytes: number; route: "webrtc" | "relay-rpc" }> {
  if (opts.hasDirectRtc && opts.totalSize > 0 && opts.totalSize <= opts.maxTotalBytes && !opts.signal?.aborted) {
    const ticket = await opts.getTicket().catch(() => null);
    if (ticket?.token && !opts.signal?.aborted) {
      let chunksLoaded = 0;
      const rtcRes = await opts
        .rtcGetFile(
          { token: ticket.token, ...(ticket.entryPath ? { path: ticket.entryPath } : {}) },
          {
            signal: opts.signal,
            maxBufferBytes: opts.maxTotalBytes,
            onProgress: (loadedBytes, totalBytes) => {
              chunksLoaded += 1;
              opts.onProgress?.({ loadedBytes, totalBytes: totalBytes || opts.totalSize, chunksLoaded });
            },
          },
        )
        .catch(() => null);
      if (rtcRes && rtcRes.bytes.byteLength === opts.totalSize) {
        return { bytes: rtcRes.bytes, loadedBytes: rtcRes.bytes.byteLength, route: "webrtc" };
      }
    }
  }
  const fallbackFn = opts.fetchChunksFallback ?? fetchMobileFileChunksConcurrent;
  const downloaded = await fallbackFn({
    totalSize: opts.totalSize,
    maxTotalBytes: opts.maxTotalBytes,
    initialChunkBytes: opts.initialChunkBytes,
    signal: opts.signal,
    decodeBase64: opts.decodeBase64,
    onProgress: opts.onProgress,
    readChunk: opts.readChunk,
  });
  return { bytes: downloaded.bytes, loadedBytes: downloaded.loadedBytes, route: "relay-rpc" };
}

/**
 * Downloads media or an external binary into native `MediaCache`, trying WebRTC `hp-get`
 * direct streaming first and seamlessly falling back to concurrent Relay chunk fetches.
 */
export async function downloadMobileMediaCacheWithRtcOrRelay(opts: {
  expectedSize?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  hasDirectRtc: boolean;
  getTicket: () => Promise<MobileRtcMediaTicket | null>;
  rtcGetFile: (
    req: MobileRtcGetFileRequest,
    getOpts: MobileRtcGetFileOptions,
  ) => Promise<MobileRtcGetFileResult | null>;
  readChunk: (params: { offset: number; length: number }) => Promise<MobileRelayReadChunkResult>;
  writeChunk: (offset: number, base64: string, truncate: boolean) => Promise<void>;
  commitFile: (expectedSize: number) => Promise<string>;
  onProgress?: (progress: MobileRelayMediaProgress) => void;
}): Promise<{ cachedName: string; size: number; mime: string; route: "webrtc" | "relay-rpc" }> {
  const maxBytes = opts.maxBytes ?? MOBILE_RELAY_MEDIA_MAX_BYTES;
  if (opts.hasDirectRtc && !opts.signal?.aborted) {
    const ticket = await opts.getTicket().catch(() => null);
    if (ticket?.token && !opts.signal?.aborted) {
      const rtcLoaded = await tryMobileRtcDownloadToMediaCache({
        ticket,
        maxBytes,
        expectedSize: opts.expectedSize,
        signal: opts.signal,
        rtcGetFile: opts.rtcGetFile,
        writeChunk: opts.writeChunk,
        commitFile: opts.commitFile,
        onProgress: opts.onProgress,
      }).catch(() => null);
      if (rtcLoaded) {
        return { ...rtcLoaded, route: "webrtc" };
      }
    }
  }
  const loaded = await fetchMobileMediaViaRelayChunks({
    expectedSize: opts.expectedSize,
    maxBytes,
    signal: opts.signal,
    readChunk: opts.readChunk,
    writeChunk: opts.writeChunk,
    commitFile: opts.commitFile,
    onProgress: opts.onProgress,
  });
  return { cachedName: loaded.cachedName, size: loaded.size, mime: loaded.mime, route: "relay-rpc" };
}
