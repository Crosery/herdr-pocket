import { FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS, utf8Decode, type FileEncoding, type FilePreviewStage, type FileTransferRoute, type PortalFileTicket } from "@herdr-pocket/protocol";
import { fetchFileChunksConcurrent, type ChunkFetchSlice } from "./chunkedMediaFetch";
import { FILE_FULL_LOAD_MAX_BYTES, isAbortError } from "./fileFullLoad";
import { raceWithFirstByteTimeout } from "./filePreviewTelemetry";
import { extractHtmlTitleFromText, sanitizeHtmlPreviewTitle } from "./htmlPreview";

/**
 * Maximum media file size (`64 MiB`) prefetched directly over WebRTC `hp-get` ahead of Relay HTTP
 * Range streaming; larger videos (`> 64 MiB`) prefer HTTP Range streaming so playback starts immediately.
 */
export const WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES = 64 * 1024 * 1024;
/** Maximum remote file size (`128 MiB`) fetched directly via WebRTC `hp-get` for PDF/Office binaries. */
export const WEBRTC_DIRECT_FETCH_MAX_BYTES = 128 * 1024 * 1024;
/** Minimum remote text/code size (`256 KiB`) eligible for WebRTC `hp-get` / Relay HTTP stream fast path. */
export const WEBRTC_LARGE_TEXT_P2P_MIN_BYTES = 256 * 1024;
/**
 * Maximum remote HTML size (`512 KiB`) permitted to use single-frame JSON RPC `portal.bundleHtml`
 * for relative asset inlining. Larger HTML documents (`512 KiB < size <= 32 MiB`) stream over
 * LAN HTTP, WebRTC `hp-get`, or independent Relay HTTP `/v1/portal-fs/stream` (gzip) so multi-MB
 * JSON frames never block Relay control WebSocket heartbeats or `hp-bulk`.
 */
export const REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES = 512 * 1024;
/**
 * Chunk size (`256 KiB`) for Relay control-WS `files.readChunk` fallback when independent HTTP
 * streaming is unavailable (e.g. legacy Relays), keeping each WS frame well under 0.5s so heartbeat
 * pongs and small file reads always preempt cleanly.
 */
export const RELAY_SAFE_CHUNK_BYTES = 256 * 1024;
/** Response header emitted by Relay `/v1/portal-fs/stream` carrying exact uncompressed size under gzip. */
export const PORTAL_STREAM_RAW_SIZE_HEADER = "x-pocket-raw-size";
/** Mirrors hostd `BUNDLE_HTML_MAX_TOTAL` (`12 MiB`) kept exported for compatibility checks. */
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

export interface FetchRelayHttpStreamResult {
  bytes: Uint8Array;
  size: number;
  mime: string;
}

/**
 * Downloads a remote file over an independent Relay HTTP `/v1/portal-fs/stream/<token>/<name>`
 * connection (completely off the Relay control WebSocket), transparently honoring `Accept-Encoding: gzip`
 * and computing exact progress against `X-Pocket-Raw-Size` (falling back to `Content-Length` / `expectedSize`).
 */
export async function fetchRelayHttpStreamBytes(opts: {
  url: string;
  expectedSize?: number | null;
  maxBytes: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  firstByteTimeoutMs?: number;
  onFirstByte?: () => void;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
}): Promise<FetchRelayHttpStreamResult | null> {
  if (opts.signal?.aborted) {
    throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const firstByteMs = opts.firstByteTimeoutMs && opts.firstByteTimeoutMs > 0 ? opts.firstByteTimeoutMs : 0;
  const fbCtrl = firstByteMs > 0 && typeof AbortController !== "undefined" ? new AbortController() : null;
  let firstByteTimedOut = false;
  let fbTimer: ReturnType<typeof setTimeout> | null = null;
  const onParentAbort = () => fbCtrl?.abort(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  if (fbCtrl) {
    opts.signal?.addEventListener("abort", onParentAbort, { once: true });
    fbTimer = setTimeout(() => { firstByteTimedOut = true; fbCtrl.abort(new DOMException("first_byte_timeout", "AbortError")); }, firstByteMs);
    (fbTimer as { unref?: () => void }).unref?.();
  }
  const clearFbTimer = () => { if (fbTimer !== null) { clearTimeout(fbTimer); fbTimer = null; } };
  const cleanupFb = () => { clearFbTimer(); if (fbCtrl) opts.signal?.removeEventListener("abort", onParentAbort); };
  const effSignal = fbCtrl?.signal ?? opts.signal;
  let res: Response;
  try {
    res = await fetchFn(opts.url, { ...(effSignal ? { signal: effSignal } : {}) });
  } catch (err) {
    cleanupFb();
    if (firstByteTimedOut && !opts.signal?.aborted) return null;
    if (opts.signal?.aborted || isAbortError(err)) throw err;
    return null;
  }
  if (!res.ok) { cleanupFb(); return null; }

  const rawSizeHeader = Number.parseInt(res.headers.get(PORTAL_STREAM_RAW_SIZE_HEADER) ?? "", 10);
  const hasRawSizeHeader = Number.isFinite(rawSizeHeader) && rawSizeHeader > 0;
  const contentLenHeader = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  const declaredTotal = hasRawSizeHeader ? rawSizeHeader : Number.isFinite(contentLenHeader) && contentLenHeader > 0 ? contentLenHeader : typeof opts.expectedSize === "number" && Number.isFinite(opts.expectedSize) && opts.expectedSize > 0 ? opts.expectedSize : 0;
  if (declaredTotal > opts.maxBytes) { cleanupFb(); throw new Error("超过中继预览上限，请用直连或下载查看"); }

  const mime = res.headers.get("content-type") || "application/octet-stream";
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      while (true) {
        if (opts.signal?.aborted) { void reader.cancel().catch(() => {}); throw opts.signal.reason ?? new DOMException("Aborted", "AbortError"); }
        const { done, value } = await reader.read();
        if (done) { clearFbTimer(); break; }
        if (!value || value.byteLength === 0) continue;
        if (received === 0) { clearFbTimer(); opts.onFirstByte?.(); }
        received += value.byteLength;
        if (received > opts.maxBytes) { void reader.cancel().catch(() => {}); throw new Error("超过中继预览上限，请用直连或下载查看"); }
        chunks.push(value);
        opts.onProgress?.(received, Math.max(declaredTotal, received));
      }
    } catch (err) {
      if (firstByteTimedOut && !opts.signal?.aborted) return null;
      if (opts.signal?.aborted || isAbortError(err)) throw err;
      if (err instanceof Error && err.message.includes("上限")) throw err;
      return null;
    } finally { reader.releaseLock(); cleanupFb(); }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (hasRawSizeHeader && bytes.byteLength !== rawSizeHeader) return null;
    return { bytes, size: bytes.byteLength, mime };
  }

  try {
    const buf = new Uint8Array(await res.arrayBuffer());
    clearFbTimer();
    if (buf.byteLength > opts.maxBytes) throw new Error("超过中继预览上限，请用直连或下载查看");
    if (hasRawSizeHeader && buf.byteLength !== rawSizeHeader) return null;
    if (buf.byteLength > 0) opts.onFirstByte?.();
    opts.onProgress?.(buf.byteLength, Math.max(declaredTotal, buf.byteLength));
    return { bytes: buf, size: buf.byteLength, mime };
  } catch (err) {
    if (firstByteTimedOut && !opts.signal?.aborted) return null;
    if (opts.signal?.aborted || isAbortError(err)) throw err;
    if (err instanceof Error && err.message.includes("上限")) throw err;
    return null;
  } finally { cleanupFb(); }
}

export interface LockedRemotePreviewState {
  scopeKey: string;
  active: boolean;
  latchedForRoute: boolean;
}

/**
 * Locks the remote preview resolver choice per file identity scope so background `hasDirectRoute`
 * connect/disconnect NEVER clears or re-downloads an active/rendered file, while still allowing a
 * one-way cold-start hydration (`false -> true`) when pure-Relay media receives Relay auth after
 * frame-1 boot (`!hasDirectRoute && isDirectStreamMedia && hasRelayStreamAuth`).
 */
export function resolveLockedRemotePreviewState(opts: {
  prev: LockedRemotePreviewState | null;
  scopeKey: string | null;
  checkingOwner: boolean;
  isLocalOwner: boolean;
  streamError: boolean;
  hasDirectRoute: boolean;
  hasRelayStreamAuth: boolean;
  isDirectStreamMedia: boolean;
  wantsResolverNow: boolean;
}): { next: LockedRemotePreviewState | null; active: boolean } {
  if (opts.streamError || !opts.scopeKey) {
    return { next: null, active: false };
  }
  if (opts.checkingOwner || opts.isLocalOwner) {
    return { next: opts.prev, active: false };
  }
  if (!opts.prev || opts.prev.scopeKey !== opts.scopeKey) {
    const next: LockedRemotePreviewState = {
      scopeKey: opts.scopeKey,
      active: opts.wantsResolverNow,
      latchedForRoute: opts.hasDirectRoute || opts.hasRelayStreamAuth,
    };
    return { next, active: next.active };
  }
  if (
    !opts.prev.active &&
    !opts.prev.latchedForRoute &&
    !opts.hasDirectRoute &&
    opts.isDirectStreamMedia &&
    opts.hasRelayStreamAuth &&
    opts.wantsResolverNow
  ) {
    const upgraded: LockedRemotePreviewState = {
      scopeKey: opts.scopeKey,
      active: true,
      latchedForRoute: true,
    };
    return { next: upgraded, active: true };
  }
  return { next: opts.prev, active: opts.prev.active };
}

/**
 * Resolves the active HTML preview result for the current tab.
 * When `htmlKey` is non-null, requires exact `capHtmlResolvedFor === htmlKey` (so `agentCwd` or
 * `directHtmlUrl` changes never serve a stale URL). When `htmlKey` is temporarily `null`, preserves
 * the loaded document ONLY when `!streamError` and both `loadedHtmlScopeKey` and `htmlResult.scopeKey`
 * match `fileIdentityScopeKey`.
 */
export function resolveActiveHtmlPreview<
  T extends { capHtmlResolvedFor: string; scopeKey?: string | null },
>(opts: {
  htmlResult: T | null;
  htmlKey: string | null;
  streamError: boolean;
  fileIdentityScopeKey: string | null;
  loadedHtmlScopeKey: string | null;
}): T | null {
  const { htmlResult, htmlKey, streamError, fileIdentityScopeKey, loadedHtmlScopeKey } = opts;
  if (!htmlResult) return null;
  if (htmlKey !== null && htmlResult.capHtmlResolvedFor === htmlKey) {
    return htmlResult;
  }
  if (
    htmlKey === null &&
    !streamError &&
    fileIdentityScopeKey !== null &&
    loadedHtmlScopeKey === fileIdentityScopeKey &&
    htmlResult.scopeKey === fileIdentityScopeKey
  ) {
    return htmlResult;
  }
  return null;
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
  probeLanHttpUrl?: (url: string, signal?: AbortSignal) => Promise<boolean>;
  fetchFn?: typeof fetch;
  fetchWebRtcFile: (
    ticket: PortalFileTicket,
    signal?: AbortSignal,
    onFirstByte?: () => void,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  requestRelayStreamUrl: (signal?: AbortSignal) => Promise<string | null>;
  directFirstByteTimeoutMs?: number;
  onTripDirectBreaker?: (route: FileTransferRoute, reason: string) => void;
  onStage?: (stage: FilePreviewStage, route: FileTransferRoute, meta?: { bytes?: number; reason?: string }) => void;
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

  const directTimeoutMs = opts.directFirstByteTimeoutMs ?? FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS;
  const candidateUrl = ticket ? opts.buildLanHttpUrl() : null;
  if (candidateUrl && ticket) {
    opts.onStage?.("fetch_start", "http-p2p", { bytes: ticketSize });
    const headRace = await raceWithFirstByteTimeout<boolean>({
      timeoutMs: directTimeoutMs,
      signal: opts.probeSignal ?? opts.signal,
      onTimeout: () => {
        opts.onTripDirectBreaker?.("http-p2p", "first_byte_timeout");
        opts.onStage?.("fallback", "http-p2p", { bytes: ticketSize, reason: "first_byte_timeout" });
      },
      run: async (sig, markFirstByte) => {
        const ok = opts.probeLanHttpUrl
          ? await opts.probeLanHttpUrl(candidateUrl, sig).catch(() => false)
          : await fetchFn(candidateUrl, { method: "HEAD", signal: sig }).then((r) => r.ok).catch(() => false);
        if (ok) markFirstByte();
        return ok;
      },
    });
    const headOk = Boolean(headRace.value);
    if (opts.signal?.aborted) return { kind: "none", size: ticketSize };
    if (headOk) {
      opts.onStage?.("first_byte", "http-p2p", { bytes: ticketSize });
      if (opts.isHtml && !opts.nativeAvailable && isCrossOriginHttpUrl(candidateUrl, opts.currentOrigin)) {
        const htmlText = await fetchFn(candidateUrl, { ...(opts.signal ? { signal: opts.signal } : {}) }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
        if (htmlText !== null) return { kind: "web-blob-html", html: htmlText, title: extractHtmlTitleFromText(htmlText, opts.fallbackTitle), size: ticketSize, via: "http-p2p-blob" };
      }
      return { kind: "stream-url", url: candidateUrl, size: ticketSize, via: "http-p2p" };
    }
  }

  if (opts.signal?.aborted) return { kind: "none", size: ticketSize };
  let webrtcHtmlAttemptedFailed = false;
  const runWebRtcBounded = async (tkt: PortalFileTicket) => {
    opts.onStage?.("fetch_start", "webrtc", { bytes: tkt.size });
    const raced = await raceWithFirstByteTimeout({
      timeoutMs: directTimeoutMs,
      signal: opts.signal,
      onTimeout: () => {
        opts.onTripDirectBreaker?.("webrtc", "first_byte_timeout");
        opts.onStage?.("fallback", "webrtc", { bytes: tkt.size, reason: "first_byte_timeout" });
      },
      run: (sig, markFirstByte) => opts.fetchWebRtcFile(tkt, sig, markFirstByte).then((got) => { if (got) markFirstByte(); return got; }),
    });
    if (raced.value) opts.onStage?.("first_byte", "webrtc", { bytes: raced.value.size || tkt.size });
    else if (!raced.timedOut && !opts.signal?.aborted) opts.onStage?.("fallback", "webrtc", { bytes: tkt.size, reason: "webrtc_failed" });
    return raced.value;
  };

  if (ticket && opts.hasHealthyWebRtc) {
    if (opts.isDirectStreamMedia && ticket.size <= WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES) {
      const got = await runWebRtcBounded(ticket);
      if (got) return { kind: "media-blob", blob: got.blob, size: got.size || got.blob.size || ticket.size, via: "webrtc" };
    }
    if (opts.isDirectFetchBinary && ticket.size <= WEBRTC_DIRECT_FETCH_MAX_BYTES) {
      const got = await runWebRtcBounded(ticket);
      if (got) {
        const bytes = new Uint8Array(await got.blob.arrayBuffer());
        return { kind: "binary-bytes", bytes, size: got.size || bytes.byteLength || ticket.size, via: "webrtc" };
      }
    }
    if (opts.isHtml && ticket.size > REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES && ticket.size <= REMOTE_MEM_HTML_MAX_BYTES) {
      const got = await runWebRtcBounded(ticket);
      if (got) {
        const rawBytes = new Uint8Array(await got.blob.arrayBuffer());
        const html = decodeTextBytesWithEncoding(rawBytes, "utf-8");
        return { kind: "p2p-html", html, title: extractHtmlTitleFromText(html, opts.fallbackTitle), size: got.size || rawBytes.byteLength || ticket.size, via: "webrtc" };
      }
      webrtcHtmlAttemptedFailed = true;
    }
  }

  if (opts.signal?.aborted) return { kind: "none", size: ticketSize };
  if (opts.isDirectStreamMedia) {
    opts.onStage?.("fetch_start", "relay-stream", { bytes: ticketSize });
    const relayUrl = await opts.requestRelayStreamUrl(opts.signal).catch(() => null);
    if (relayUrl) {
      opts.onStage?.("first_byte", "relay-stream", { bytes: ticketSize });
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
  /**
   * When true (or when `requestRelayStreamUrl` is supplied), probes lightweight `portal.fileTicket`
   * first whenever `knownSize` is absent so `> 512 KiB` HTML never sends a multi-MB `portal.bundleHtml`
   * JSON frame over the Relay control WebSocket.
   */
  probeSizeFirst?: boolean;
  signal?: AbortSignal;
  hasHealthyWebRtc?: boolean;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  callBundleHtml: () => Promise<{ html: string; title?: string }>;
  callFileTicket: () => Promise<PortalFileTicket>;
  fetchWebRtcFile?: (
    ticket: PortalFileTicket,
    signal?: AbortSignal,
    onFirstByte?: () => void,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  requestRelayStreamUrl?: (signal?: AbortSignal) => Promise<string | null>;
  directFirstByteTimeoutMs?: number;
  onTripDirectBreaker?: (route: FileTransferRoute, reason: string) => void;
  onStage?: (stage: FilePreviewStage, route: FileTransferRoute, meta?: { bytes?: number; reason?: string }) => void;
  fetchFn?: typeof fetch;
  readChunk: (offset: number, length: number) => Promise<ChunkFetchSlice>;
}

/**
 * Fetches a remote HTML document for preview up to `REMOTE_MEM_HTML_MAX_BYTES` (32 MiB):
 * 1. When size `<= 512 KiB` (`REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES`), uses `portal.bundleHtml` so
 *    relative CSS/JS/images inline in 1 fast RTT without stalling the Relay control WebSocket.
 * 2. When size is `512 KiB < size <= 32 MiB` (e.g. 5.2 MB / 19.9 MB delivery reports) OR `portal.bundleHtml` fails:
 *    - Priority A: WebRTC `hp-get` dedicated binary stream if a healthy WebRTC link is open,
 *    - Priority B: independent Relay HTTP `/v1/portal-fs/stream` connection (with streaming gzip +
 *      `X-Pocket-Raw-Size` progress; 0 bytes over the Relay control WebSocket!),
 *    - Priority C (legacy Relay fallback): 4-concurrent `256 KiB` `files.readChunk` so heartbeats always preempt.
 * 3. Always sanitizes `<title>` control characters so desktop capability URLs never fail validation.
 */
export async function fetchRemoteHtmlBundleWithFallback(
  opts: FetchRemoteHtmlBundleOptions,
): Promise<{ html: string; title: string; size: number; via: "bundle" | "webrtc" | "relay-stream" | "relay-chunks" }> {
  let ticket: PortalFileTicket | null = opts.prefetchedTicket ?? null;
  let knownSize =
    typeof opts.knownSize === "number" && Number.isFinite(opts.knownSize) && opts.knownSize >= 0
      ? opts.knownSize
      : ticket && Number.isFinite(ticket.size) && ticket.size >= 0
        ? ticket.size
        : null;

  if (knownSize !== null && knownSize > REMOTE_MEM_HTML_MAX_BYTES) {
    throw new Error("超过中继预览上限，请用直连或下载查看");
  }

  // Probe lightweight file metadata first when Relay streaming is available so >512 KiB HTML
  // never emits a giant single-frame `portal.bundleHtml` JSON over the control WS.
  if (knownSize === null && !ticket && (opts.probeSizeFirst || Boolean(opts.requestRelayStreamUrl))) {
    try {
      const probed = await opts.callFileTicket();
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (probed.isDir) {
        throw new Error("目标不是 HTML 文件");
      }
      if (probed.size === 0) {
        return {
          html: "",
          title: sanitizeHtmlPreviewTitle(undefined, opts.fallbackTitle),
          size: 0,
          via: "relay-chunks",
        };
      }
      if (probed.size > REMOTE_MEM_HTML_MAX_BYTES) {
        throw new Error("超过中继预览上限，请用直连或下载查看");
      }
      ticket = probed;
      knownSize = probed.size;
    } catch (probeErr) {
      if (
        isAbortError(probeErr) ||
        opts.signal?.aborted ||
        isPermanentHtmlFetchError(probeErr) ||
        (probeErr instanceof Error && (probeErr.message.includes("上限") || probeErr.message.includes("HTML")))
      ) {
        throw probeErr;
      }
      // Legacy hostd lacking `portal.fileTicket` or transient probe failure: fall through to bundleHtml.
    }
  }

  let bundleErr: unknown = null;
  if (knownSize === null || knownSize <= REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES) {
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

  // Stream path for >512 KiB..32 MiB HTML or failed/oversized `portal.bundleHtml`
  if (!ticket) {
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
    const webrtcFetch = opts.fetchWebRtcFile;
    opts.onStage?.("fetch_start", "webrtc", { bytes: ticket.size });
    const raced = await raceWithFirstByteTimeout({
      timeoutMs: opts.directFirstByteTimeoutMs ?? FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS,
      signal: opts.signal,
      onTimeout: () => {
        opts.onTripDirectBreaker?.("webrtc", "first_byte_timeout");
        opts.onStage?.("fallback", "webrtc", { bytes: ticket.size, reason: "first_byte_timeout" });
      },
      run: (sig, markFirstByte) => webrtcFetch(ticket!, sig, markFirstByte).then((g) => { if (g) markFirstByte(); return g; }),
    });
    const got = raced.value;
    if (got) {
      opts.onStage?.("first_byte", "webrtc", { bytes: got.size || ticket.size });
      const rawBytes = new Uint8Array(await got.blob.arrayBuffer());
      const html = decodeTextBytesWithEncoding(rawBytes, "utf-8");
      return { html, title: extractHtmlTitleFromText(html, opts.fallbackTitle), size: got.size || rawBytes.byteLength || ticket.size, via: "webrtc" };
    }
  }

  if (opts.requestRelayStreamUrl) {
    opts.onStage?.("fetch_start", "relay-stream", { bytes: ticket.size });
    const streamUrl = await opts.requestRelayStreamUrl(opts.signal).catch(() => null);
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
    if (streamUrl) {
      const streamed = await fetchRelayHttpStreamBytes({
        url: streamUrl,
        expectedSize: ticket.size,
        maxBytes: REMOTE_MEM_HTML_MAX_BYTES,
        signal: opts.signal,
        fetchFn: opts.fetchFn,
        onFirstByte: () => opts.onStage?.("first_byte", "relay-stream", { bytes: ticket.size }),
        onProgress: opts.onProgress,
      });
      if (streamed) {
        const html = decodeTextBytesWithEncoding(streamed.bytes, "utf-8");
        return { html, title: extractHtmlTitleFromText(html, opts.fallbackTitle), size: streamed.size || ticket.size, via: "relay-stream" };
      }
      if (!opts.signal?.aborted) opts.onStage?.("fallback", "relay-stream", { bytes: ticket.size, reason: "truncated" });
    }
  }

  const chunked = await fetchFileChunksConcurrent({
    totalSize: ticket.size,
    maxTotalBytes: REMOTE_MEM_HTML_MAX_BYTES,
    initialChunkBytes: RELAY_SAFE_CHUNK_BYTES,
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
    onFirstByte?: () => void,
  ) => Promise<{ blob: Blob; mime: string; size: number } | null>;
  requestRelayStreamUrl?: (signal?: AbortSignal) => Promise<string | null>;
  directFirstByteTimeoutMs?: number;
  onTripDirectBreaker?: (route: FileTransferRoute, reason: string) => void;
  onStage?: (stage: FilePreviewStage, route: FileTransferRoute, meta?: { bytes?: number; reason?: string }) => void;
  fetchFn?: typeof fetch;
  readChunk: (offset: number, length: number) => Promise<ChunkFetchSlice>;
}

/**
 * Loads a truncated remote text/code/MD/JSON/CSV file (up to 32 MiB) via:
 * 1. P2P binary stream when direct-connected (`> 256 KiB`),
 * 2. Independent Relay HTTP `/v1/portal-fs/stream` (gzip compressed, 0 control-WS blocking) when `> 256 KiB`,
 * 3. 4-concurrent `256 KiB` `files.readChunk` fallback for legacy Relays.
 */
export async function loadRemoteTextFileConcurrent(
  opts: LoadRemoteTextConcurrentOptions,
): Promise<{
  text: string;
  complete: boolean;
  cappedBySafetyCeiling: boolean;
  via: "p2p" | "relay-stream" | "relay-chunks";
}> {
  const cappedBySafetyCeiling = opts.totalSize > FILE_FULL_LOAD_MAX_BYTES;
  const canTryP2p =
    opts.hasDirectLink &&
    !cappedBySafetyCeiling &&
    opts.totalSize > WEBRTC_LARGE_TEXT_P2P_MIN_BYTES &&
    Boolean(opts.callFileTicket && opts.fetchP2pFile);

  if (canTryP2p && opts.callFileTicket && opts.fetchP2pFile) {
    const p2pFetch = opts.fetchP2pFile;
    const ticket = await opts.callFileTicket().catch(() => null);
    if (ticket && !ticket.isDir && ticket.size <= FILE_FULL_LOAD_MAX_BYTES && !opts.signal?.aborted) {
      opts.onStage?.("fetch_start", "webrtc", { bytes: ticket.size });
      const raced = await raceWithFirstByteTimeout({
        timeoutMs: opts.directFirstByteTimeoutMs ?? FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS,
        signal: opts.signal,
        onTimeout: () => {
          opts.onTripDirectBreaker?.("webrtc", "first_byte_timeout");
          opts.onStage?.("fallback", "webrtc", { bytes: ticket.size, reason: "first_byte_timeout" });
        },
        run: (sig, markFirstByte) => p2pFetch(ticket, sig, markFirstByte).then((g) => { if (g) markFirstByte(); return g; }),
      });
      if (raced.value) {
        opts.onStage?.("first_byte", "webrtc", { bytes: raced.value.size || ticket.size });
        const rawBytes = new Uint8Array(await raced.value.blob.arrayBuffer());
        return { text: decodeTextBytesWithEncoding(rawBytes, opts.encoding), complete: true, cappedBySafetyCeiling: false, via: "p2p" };
      } else if (!raced.timedOut && !opts.signal?.aborted) {
        opts.onStage?.("fallback", "webrtc", { bytes: ticket.size, reason: "webrtc_failed" });
      }
    }
  }

  if (
    !cappedBySafetyCeiling &&
    opts.totalSize > WEBRTC_LARGE_TEXT_P2P_MIN_BYTES &&
    opts.requestRelayStreamUrl &&
    !opts.signal?.aborted
  ) {
    opts.onStage?.("fetch_start", "relay-stream", { bytes: opts.totalSize });
    const streamUrl = await opts.requestRelayStreamUrl(opts.signal).catch(() => null);
    if (streamUrl && !opts.signal?.aborted) {
      const streamed = await fetchRelayHttpStreamBytes({
        url: streamUrl,
        expectedSize: opts.totalSize,
        maxBytes: FILE_FULL_LOAD_MAX_BYTES,
        signal: opts.signal,
        fetchFn: opts.fetchFn,
        onFirstByte: () => opts.onStage?.("first_byte", "relay-stream", { bytes: opts.totalSize }),
        onProgress: opts.onProgress,
      });
      if (streamed) {
        return {
          text: decodeTextBytesWithEncoding(streamed.bytes, opts.encoding),
          complete: true,
          cappedBySafetyCeiling: false,
          via: "relay-stream",
        };
      }
      if (!opts.signal?.aborted) opts.onStage?.("fallback", "relay-stream", { bytes: opts.totalSize, reason: "truncated" });
    }
  }

  const chunked = await fetchFileChunksConcurrent({
    totalSize: opts.totalSize,
    maxTotalBytes: FILE_FULL_LOAD_MAX_BYTES,
    initialChunkBytes: RELAY_SAFE_CHUNK_BYTES,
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
