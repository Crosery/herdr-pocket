import { utf8Decode, type FileEncoding, type PortalFileTicket } from "@herdr-pocket/protocol";
import { fetchFileChunksConcurrent, type ChunkFetchSlice } from "./chunkedMediaFetch";
import { FILE_FULL_LOAD_MAX_BYTES, isAbortError } from "./fileFullLoad";
import { extractHtmlTitleFromText, sanitizeHtmlPreviewTitle } from "./htmlPreview";

/**
 * Maximum media file size (`64 MiB`) prefetched directly over WebRTC `hp-get` ahead of Relay HTTP
 * Range streaming; larger videos (`> 64 MiB`) prefer HTTP Range streaming so playback starts immediately.
 */
export const WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES = 64 * 1024 * 1024;
/** Maximum remote file size (`128 MiB`) fetched directly via WebRTC `hp-get` for PDF/Office binaries. */
export const WEBRTC_DIRECT_FETCH_MAX_BYTES = 128 * 1024 * 1024;
/** Minimum remote text/code size (`256 KiB`) eligible for WebRTC `hp-get` / P2P fast path after initial read. */
export const WEBRTC_LARGE_TEXT_P2P_MIN_BYTES = 256 * 1024;
/** Mirrors hostd `BUNDLE_HTML_MAX_TOTAL` (`12 MiB`) so >12 MiB HTML bypasses `portal.bundleHtml` directly. */
export const REMOTE_BUNDLE_HTML_MAX_BYTES = 12 * 1024 * 1024;
/** Mirrors desktop `MEM_HTML_MAX_BYTES` (`32 MiB`) for cross-host HTML preview via `hp-get` or concurrent chunks. */
export const REMOTE_MEM_HTML_MAX_BYTES = FILE_FULL_LOAD_MAX_BYTES;
/** Ticket issuance RPC timeout (ms) when a WebRTC P2P link is open (accommodates cross-host disk stat without starving). */
export const WEBRTC_FILE_TICKET_TIMEOUT_MS = 5_000;

/**
 * True when `targetUrl` is an `http:` or `https:` URL on a different origin than `currentOrigin`.
 * Used in Web/H5 mode so cross-origin LAN HTTP HTML previews are fetched and wrapped into a same-origin
 * `blob:` URL, keeping strict `WEB_APP_CSP` (`frame-src 'self' blob: data:`) completely intact with 0 blank screens.
 */
export function isCrossOriginHttpUrl(targetUrl: string, currentOrigin: string | null | undefined): boolean {
  if (!currentOrigin || currentOrigin === "null") return false;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.origin !== currentOrigin;
  } catch {
    return false;
  }
}

/** Decodes raw file bytes into a string honoring the detected/requested encoding with safe UTF-8 fallback. */
export function decodeTextBytesWithEncoding(bytes: Uint8Array, encoding?: FileEncoding | string | null): string {
  const normalized = (encoding || "utf-8").trim().toLowerCase();
  if (normalized === "utf-8" || normalized === "utf8") {
    const raw = utf8Decode(bytes);
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  }
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    const raw = utf8Decode(bytes);
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  }
}

export type RemoteP2pPreviewResolution =
  | { kind: "stream-url"; url: string; size: number; via: "http-p2p" | "relay-stream" }
  | { kind: "web-blob-html"; html: string; title: string; size: number; via: "http-p2p-blob" }
  | { kind: "media-blob"; blob: Blob; size: number; via: "webrtc" }
  | { kind: "binary-bytes"; bytes: Uint8Array; size: number; via: "webrtc" }
  | { kind: "p2p-html"; html: string; title: string; size: number; via: "webrtc" }
  | { kind: "none"; size: number; webrtcHtmlAttemptedFailed?: boolean };

/**
 * Pure gate deciding whether a remote file tab should enter the P2P/HTTP-stream preview resolver:
 * - When a direct route (`LAN`/`VPN`/`WebRTC`) is open: handles media, PDF/Office binaries, and HTML.
 * - On pure Relay (no direct route): STILL allows remote media (`isDirectStreamMedia`) when Relay
 *   auth is available so >32 MiB audio/video streams via `POST /v1/portal-fs/stream-session` (4-block prefetch).
 */
export function shouldRunRemotePreviewResolver(opts: {
  checkingOwner: boolean;
  isLocalOwner: boolean;
  streamError: boolean;
  effectiveRemoteDeviceId?: string;
  hasDirectRoute: boolean;
  hasRelayStreamAuth: boolean;
  isDirectStreamMedia: boolean;
  isDirectFetchBinary: boolean;
  isHtml: boolean;
}): boolean {
  if (opts.checkingOwner || opts.isLocalOwner || opts.streamError || !opts.effectiveRemoteDeviceId) {
    return false;
  }
  if (opts.hasDirectRoute && (opts.isDirectStreamMedia || opts.isDirectFetchBinary || opts.isHtml)) {
    return true;
  }
  return Boolean(opts.isDirectStreamMedia && opts.hasRelayStreamAuth);
}

export interface ResolveRemoteP2pFilePreviewOptions {
  /** Host file ticket; optional (`null`) on pure-Relay media streams where Relay mints the ticket directly. */
  ticket: PortalFileTicket | null;
  fallbackTitle: string;
  isDirectStreamMedia: boolean;
  isDirectFetchBinary: boolean;
  isHtml: boolean;
  nativeAvailable: boolean;
  currentOrigin?: string | null;
  hasHealthyWebRtc: boolean;
  probeSignal?: AbortSignal;
  signal?: AbortSignal;
  buildLanHttpUrl: () => string | null;
  probeLanHttpUrl?: (url: string) => Promise<boolean>;
  fetchFn?: typeof fetch;
  fetchWebRtcFile: (
    ticket: PortalFileTicket,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  requestRelayStreamUrl: (signal?: AbortSignal) => Promise<string | null>;
}

/**
 * Deterministic 3-tier remote file preview resolver:
 * 1. LAN/VPN direct HTTP (`buildPortalP2pUrl` + `HEAD`); in Web/H5 mode, cross-origin LAN HTML is
 *    fetched to text and wrapped into a same-origin `blob:` URL so strict `WEB_APP_CSP` never blanks it.
 * 2. WebRTC P2P binary `hp-get` (`fetchPortalFileP2p`) BEFORE Relay HTTP proxy:
 *    - media `<= 64 MiB` (`WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES`)
 *    - PDF/Office binaries `<= 128 MiB`
 *    - HTML `12 MiB < size <= 32 MiB` (bypasses 12 MiB `portal.bundleHtml` ceiling immediately)
 * 3. Relay HTTP Range streaming fallback (media only: pure Relay without P2P, >64 MiB video, or `hp-get` failed).
 */
export async function resolveRemoteP2pFilePreview(
  opts: ResolveRemoteP2pFilePreviewOptions,
): Promise<RemoteP2pPreviewResolution> {
  const { ticket } = opts;
  if (ticket?.isDir) return { kind: "none", size: 0 };
  const ticketSize = ticket?.size ?? 0;
  const fetchFn = opts.fetchFn ?? fetch;

  // Priority 1: LAN/VPN direct HTTP (0-copy)
  const candidateUrl = ticket ? opts.buildLanHttpUrl() : null;
  if (candidateUrl && ticket) {
    const headOk = opts.probeLanHttpUrl
      ? await opts.probeLanHttpUrl(candidateUrl).catch(() => false)
      : await fetchFn(candidateUrl, {
          method: "HEAD",
          ...(opts.probeSignal ? { signal: opts.probeSignal } : {}),
        })
          .then((r) => r.ok)
          .catch(() => false);
    if (opts.signal?.aborted) return { kind: "none", size: ticketSize };
    if (headOk) {
      if (opts.isHtml && !opts.nativeAvailable && isCrossOriginHttpUrl(candidateUrl, opts.currentOrigin)) {
        const htmlText = await fetchFn(candidateUrl, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        })
          .then((r) => (r.ok ? r.text() : null))
          .catch(() => null);
        if (htmlText !== null) {
          return {
            kind: "web-blob-html",
            html: htmlText,
            title: extractHtmlTitleFromText(htmlText, opts.fallbackTitle),
            size: ticketSize,
            via: "http-p2p-blob",
          };
        }
      }
      return { kind: "stream-url", url: candidateUrl, size: ticketSize, via: "http-p2p" };
    }
  }

  if (opts.signal?.aborted) return { kind: "none", size: ticketSize };

  let webrtcHtmlAttemptedFailed = false;

  // Priority 2: WebRTC P2P binary `hp-get` BEFORE Relay HTTP stream
  if (ticket && opts.hasHealthyWebRtc) {
    if (opts.isDirectStreamMedia && ticket.size <= WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES) {
      const got = await opts.fetchWebRtcFile(ticket, opts.signal).catch(() => null);
      if (got) {
        return {
          kind: "media-blob",
          blob: got.blob,
          size: got.size || got.blob.size || ticket.size,
          via: "webrtc",
        };
      }
    }
    if (opts.isDirectFetchBinary && ticket.size <= WEBRTC_DIRECT_FETCH_MAX_BYTES) {
      const got = await opts.fetchWebRtcFile(ticket, opts.signal).catch(() => null);
      if (got) {
        const bytes = new Uint8Array(await got.blob.arrayBuffer());
        return {
          kind: "binary-bytes",
          bytes,
          size: got.size || bytes.byteLength || ticket.size,
          via: "webrtc",
        };
      }
    }
    if (
      opts.isHtml &&
      ticket.size > REMOTE_BUNDLE_HTML_MAX_BYTES &&
      ticket.size <= REMOTE_MEM_HTML_MAX_BYTES
    ) {
      const got = await opts.fetchWebRtcFile(ticket, opts.signal).catch(() => null);
      if (got) {
        const rawBytes = new Uint8Array(await got.blob.arrayBuffer());
        const html = decodeTextBytesWithEncoding(rawBytes, "utf-8");
        return {
          kind: "p2p-html",
          html,
          title: extractHtmlTitleFromText(html, opts.fallbackTitle),
          size: got.size || rawBytes.byteLength || ticket.size,
          via: "webrtc",
        };
      }
      webrtcHtmlAttemptedFailed = true;
    }
  }

  if (opts.signal?.aborted) return { kind: "none", size: ticketSize };

  // Priority 3: Relay HTTP Range stream fallback (media only: pure Relay, >64 MiB video, or P2P unavailable/failed)
  if (opts.isDirectStreamMedia) {
    const relayUrl = await opts.requestRelayStreamUrl(opts.signal).catch(() => null);
    if (relayUrl) {
      return { kind: "stream-url", url: relayUrl, size: ticketSize, via: "relay-stream" };
    }
  }

  return {
    kind: "none",
    size: ticketSize,
    ...(webrtcHtmlAttemptedFailed ? { webrtcHtmlAttemptedFailed: true } : {}),
  };
}

function isPermanentHtmlFetchError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = typeof (err as { code?: unknown }).code === "string"
    ? String((err as { code: string }).code).toLowerCase()
    : "";
  return code === "not_found" || code === "forbidden";
}

export interface FetchRemoteHtmlBundleOptions {
  fallbackTitle: string;
  knownSize?: number | null;
  /** Reuses a previously fetched ticket for the same file/retry cycle to avoid duplicate `portal.fileTicket` RPCs. */
  prefetchedTicket?: PortalFileTicket | null;
  /** Skips WebRTC `hp-get` when the P2P stage already attempted and failed it for this file/retry cycle. */
  skipWebRtcHpGet?: boolean;
  signal?: AbortSignal;
  hasHealthyWebRtc?: boolean;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  callBundleHtml: () => Promise<{ html: string; title?: string }>;
  callFileTicket: () => Promise<PortalFileTicket>;
  fetchWebRtcFile?: (
    ticket: PortalFileTicket,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  readChunk: (offset: number, length: number) => Promise<ChunkFetchSlice>;
}

/**
 * Fetches a remote HTML document for preview up to `REMOTE_MEM_HTML_MAX_BYTES` (32 MiB):
 * 1. When size `<= 12 MiB` (or unknown), tries `portal.bundleHtml` first so relative CSS/JS/images inline.
 * 2. When size is `12-32 MiB` OR `portal.bundleHtml` rejects/exceeds limit:
 *    - tries WebRTC `hp-get` binary transfer if a healthy WebRTC link is open,
 *    - otherwise seamlessly falls back to 4-concurrent `files.readChunk` (`fetchFileChunksConcurrent`)
 *      with adaptive chunk downgrade, zero-hole verification, and progress reporting.
 * 3. Always sanitizes `<title>` control characters so desktop capability URLs never fail validation.
 */
export async function fetchRemoteHtmlBundleWithFallback(
  opts: FetchRemoteHtmlBundleOptions,
): Promise<{ html: string; title: string; size: number; via: "bundle" | "webrtc" | "relay-chunks" }> {
  const knownSize =
    typeof opts.knownSize === "number" && Number.isFinite(opts.knownSize) && opts.knownSize >= 0
      ? opts.knownSize
      : null;

  if (knownSize !== null && knownSize > REMOTE_MEM_HTML_MAX_BYTES) {
    throw new Error("超过中继预览上限，请用直连或下载查看");
  }

  let bundleErr: unknown = null;
  if (knownSize === null || knownSize <= REMOTE_BUNDLE_HTML_MAX_BYTES) {
    try {
      const res = await opts.callBundleHtml();
      const title = sanitizeHtmlPreviewTitle(res.title, opts.fallbackTitle);
      return {
        html: res.html,
        title,
        size: knownSize ?? new TextEncoder().encode(res.html).byteLength,
        via: "bundle",
      };
    } catch (err) {
      if (isAbortError(err) || opts.signal?.aborted || isPermanentHtmlFetchError(err)) {
        throw err;
      }
      bundleErr = err;
    }
  }

  // Fallback path for 12-32 MiB HTML or failed/oversized `portal.bundleHtml`
  let ticket: PortalFileTicket;
  if (opts.prefetchedTicket) {
    ticket = opts.prefetchedTicket;
  } else {
    try {
      ticket = await opts.callFileTicket();
    } catch (ticketErr) {
      throw bundleErr ?? ticketErr;
    }
  }
  if (opts.signal?.aborted) {
    throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (ticket.isDir) {
    throw new Error("目标不是 HTML 文件");
  }
  if (ticket.size === 0) {
    return {
      html: "",
      title: sanitizeHtmlPreviewTitle(undefined, opts.fallbackTitle),
      size: 0,
      via: "relay-chunks",
    };
  }
  if (ticket.size > REMOTE_MEM_HTML_MAX_BYTES) {
    throw new Error("超过中继预览上限，请用直连或下载查看");
  }

  if (!opts.skipWebRtcHpGet && opts.hasHealthyWebRtc && opts.fetchWebRtcFile) {
    const got = await opts.fetchWebRtcFile(ticket, opts.signal).catch(() => null);
    if (got) {
      const rawBytes = new Uint8Array(await got.blob.arrayBuffer());
      const html = decodeTextBytesWithEncoding(rawBytes, "utf-8");
      return {
        html,
        title: extractHtmlTitleFromText(html, opts.fallbackTitle),
        size: got.size || rawBytes.byteLength || ticket.size,
        via: "webrtc",
      };
    }
  }

  const chunked = await fetchFileChunksConcurrent({
    totalSize: ticket.size,
    maxTotalBytes: REMOTE_MEM_HTML_MAX_BYTES,
    signal: opts.signal,
    onProgress: opts.onProgress,
    readChunk: opts.readChunk,
  });
  const html = decodeTextBytesWithEncoding(chunked.bytes, "utf-8");
  return {
    html,
    title: extractHtmlTitleFromText(html, opts.fallbackTitle),
    size: chunked.size || ticket.size,
    via: "relay-chunks",
  };
}

export interface LoadRemoteTextConcurrentOptions {
  totalSize: number;
  encoding?: FileEncoding | string | null;
  hasDirectLink: boolean;
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  callFileTicket?: () => Promise<PortalFileTicket>;
  fetchP2pFile?: (
    ticket: PortalFileTicket,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  readChunk: (offset: number, length: number) => Promise<ChunkFetchSlice>;
}

/**
 * Loads a truncated remote text/code/MD/JSON/CSV file (up to 32 MiB) via P2P binary stream when
 * direct-connected (`> 256 KiB`), or via 4-concurrent `files.readChunk` instead of serial `loadFileFull`.
 */
export async function loadRemoteTextFileConcurrent(
  opts: LoadRemoteTextConcurrentOptions,
): Promise<{
  text: string;
  complete: boolean;
  cappedBySafetyCeiling: boolean;
  via: "p2p" | "relay-chunks";
}> {
  const cappedBySafetyCeiling = opts.totalSize > FILE_FULL_LOAD_MAX_BYTES;
  const canTryP2p =
    opts.hasDirectLink &&
    !cappedBySafetyCeiling &&
    opts.totalSize > WEBRTC_LARGE_TEXT_P2P_MIN_BYTES &&
    Boolean(opts.callFileTicket && opts.fetchP2pFile);

  if (canTryP2p && opts.callFileTicket && opts.fetchP2pFile) {
    const ticket = await opts.callFileTicket().catch(() => null);
    if (ticket && !ticket.isDir && ticket.size <= FILE_FULL_LOAD_MAX_BYTES && !opts.signal?.aborted) {
      const got = await opts.fetchP2pFile(ticket, opts.signal).catch(() => null);
      if (got) {
        const rawBytes = new Uint8Array(await got.blob.arrayBuffer());
        return {
          text: decodeTextBytesWithEncoding(rawBytes, opts.encoding),
          complete: true,
          cappedBySafetyCeiling: false,
          via: "p2p",
        };
      }
    }
  }

  const chunked = await fetchFileChunksConcurrent({
    totalSize: opts.totalSize,
    maxTotalBytes: FILE_FULL_LOAD_MAX_BYTES,
    signal: opts.signal,
    onProgress: opts.onProgress,
    readChunk: opts.readChunk,
  });
  return {
    text: decodeTextBytesWithEncoding(chunked.bytes, opts.encoding),
    complete: !cappedBySafetyCeiling,
    cappedBySafetyCeiling,
    via: "relay-chunks",
  };
}
