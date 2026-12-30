/**
 * Authenticated HTTP Range streaming proxy for remote host files over Relay.
 *
 * Security & resource invariants:
 * - Session creation (`POST /v1/portal-fs/stream-session`) requires valid viewer/admin Bearer auth,
 *   verifies target host/agent ownership, and delegates canonical path & private-file checks to the
 *   host via `portal.fileTicket`.
 * - Stream URLs (`/v1/portal-fs/stream/<opaqueToken>/<safeName>`) NEVER contain the viewer's Bearer
 *   token; they carry only a short-lived 256-bit cryptographically random opaque single-file token.
 * - Zero whole-file RAM buffering: reads bounded 256 KiB blocks via `files.readChunk`, backed by a
 *   strictly capped 8 MiB global LRU cache and single-flight deduplication, with backpressure (`drain`)
 *   and immediate `AbortController` cancellation on client disconnect or device revocation.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import type { Writable } from "node:stream";
import { createGzip, type Gzip } from "node:zlib";
import {
  RELAY_PORTAL_STREAM_PREFIX,
  RELAY_PORTAL_STREAM_SESSION_PATH,
  type Device,
  type PortalFileTicket,
  type RelayPortalStreamSessionResponse,
  type RpcError,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import type { EventInput } from "./eventlog.ts";

/** Cryptographic entropy (bytes) for each opaque single-file stream token (256-bit base64url). */
export const PORTAL_STREAM_TOKEN_BYTES = 32;
/** Absolute lifetime (ms) of a minted stream session (15 minutes, clamped to host fileTicket TTL). */
export const PORTAL_STREAM_SESSION_TTL_MS = 15 * 60_000;
/** Idle expiration window (ms) for unused stream sessions (5 minutes). */
export const PORTAL_STREAM_SESSION_IDLE_TTL_MS = 5 * 60_000;
/** Periodic background cleanup cadence (ms) for expired sessions and stale cache blocks. */
export const PORTAL_STREAM_SWEEP_INTERVAL_MS = 60_000;
/** Global ceiling on simultaneously retained stream sessions across the Relay. */
export const PORTAL_STREAM_MAX_SESSIONS = 256;
/** Per-host ceiling on simultaneously retained stream sessions. */
export const PORTAL_STREAM_MAX_SESSIONS_PER_DEVICE = 32;
/** Global ceiling on concurrent in-flight HTTP GET media streams. */
export const PORTAL_STREAM_MAX_ACTIVE_REQUESTS = 64;
/** Per-host ceiling on concurrent in-flight HTTP GET media streams (allows 24+ parallel Range requests). */
export const PORTAL_STREAM_MAX_ACTIVE_REQUESTS_PER_DEVICE = 32;
/** Per-host semaphore capping simultaneous `files.readChunk` RPCs to protect host WS responsiveness. */
export const PORTAL_STREAM_MAX_CONCURRENT_HOST_READS = 8;
/** Aligned block size (256 KiB) fetched per `files.readChunk` RPC; keeps base64 WS frames compact. */
export const PORTAL_STREAM_BLOCK_BYTES = 256 * 1024;
/** Hard global RAM ceiling (8 MiB) for the shared block LRU cache across all active streams. */
export const PORTAL_STREAM_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Hard entry cap for cached blocks (32 x 256 KiB = 8 MiB). */
export const PORTAL_STREAM_CACHE_MAX_ENTRIES = 32;
/** Maximum retention age (ms) for cached file blocks. */
export const PORTAL_STREAM_CACHE_TTL_MS = 60_000;
/** Bounded parallel lookahead prefetch window (4 aligned blocks within the requested Range). */
export const PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS = 4;
/** Initial first-block slow-start prefetch width (avoids wasted reads on probe-and-seek aborts). */
const PORTAL_STREAM_INITIAL_PREFETCH_BLOCKS = 2;
/** RPC timeout (ms) for host `portal.fileTicket` validation during session creation. */
export const PORTAL_STREAM_TICKET_TIMEOUT_MS = 15_000;
/** RPC timeout (ms) for each `files.readChunk` block read. */
export const PORTAL_STREAM_CHUNK_TIMEOUT_MS = 20_000;
/** JSON body limit (16 KiB) for `POST /v1/portal-fs/stream-session`. */
export const PORTAL_STREAM_BODY_MAX_BYTES = 16 * 1024;
/** Maximum accepted path string length for stream session creation. */
export const PORTAL_STREAM_MAX_PATH_LENGTH = 4_096;
/** Maximum accepted deviceId length. */
export const PORTAL_STREAM_MAX_DEVICE_ID_LENGTH = 128;
/** Maximum accepted agent key length. */
export const PORTAL_STREAM_MAX_AGENT_LENGTH = 256;
/** Maximum sanitized filename length placed in the opaque stream URL segment. */
export const PORTAL_STREAM_MAX_SAFE_FILENAME_LEN = 120;

const STREAM_ROUTE_RE = /^\/v1\/portal-fs\/stream\/([A-Za-z0-9_-]{32,64})\/([^/]+)$/;
const RAW_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
/** Hardened sandbox CSP attached to every `/v1/portal-fs/stream/*` response to block active content / same-origin XSS. */
export const PORTAL_STREAM_SANDBOX_CSP = "default-src 'none'; sandbox";
/** Referrer policy attached to every `/v1/portal-fs/stream/*` response. */
export const PORTAL_STREAM_REFERRER_POLICY = "no-referrer";
/** Minimum full-GET file size (bytes) eligible for on-the-fly streaming gzip compression. */
export const PORTAL_STREAM_GZIP_MIN_BYTES = 4_096;
/** Fast zlib compression level (`1`) balancing high HTML/text compression ratio with minimal CPU overhead. */
export const PORTAL_STREAM_GZIP_LEVEL = 1;
/** Custom header carrying exact uncompressed file byte size so clients render accurate progress under chunked gzip. */
export const PORTAL_STREAM_RAW_SIZE_HEADER = "X-Pocket-Raw-Size";
const PORTAL_STREAM_CORS_EXPOSE_HEADERS =
  "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, Content-Encoding, X-Pocket-Raw-Size";

const COMPRESSIBLE_EXACT_MIMES = new Set<string>([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "text/javascript",
  "image/svg+xml",
  "application/xml",
  "application/xhtml+xml",
]);

const COMPRESSIBLE_EXTENSIONS = new Set<string>([
  ".html",
  ".htm",
  ".md",
  ".markdown",
  ".mdx",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".json",
  ".jsonl",
  ".ndjson",
  ".svg",
  ".txt",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".xml",
  ".rs",
  ".py",
  ".go",
]);

/** True when a streamed file's MIME or extension represents compressible text/markup/code. */
export function isCompressiblePortalStreamFile(rawMime: string, fileName: string): boolean {
  const baseMime = (rawMime || "").split(";")[0]!.trim().toLowerCase();
  if (baseMime.startsWith("text/") || COMPRESSIBLE_EXACT_MIMES.has(baseMime)) {
    return true;
  }
  const ext = extname(fileName || "").toLowerCase();
  return COMPRESSIBLE_EXTENSIONS.has(ext);
}

/** True when the client's `Accept-Encoding` header permits `gzip` with non-zero q-value. */
export function acceptsGzipEncoding(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  if (!raw || !/\bgzip\b/i.test(raw)) return false;
  return !/\bgzip\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|$)/i.test(raw);
}

const SAFE_INLINE_MEDIA_MIME_RE = /^(?:video|audio)\/[a-z0-9][a-z0-9.+-]*$/;
const SAFE_INLINE_EXACT_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "application/pdf",
  "text/plain",
]);

/** Strips CR/LF, control chars, quotes, backslashes, semicolons, and path separators for safe `Content-Disposition`. */
export function sanitizeAttachmentHeaderFilename(rawName: string): { ascii: string; utf8Encoded: string } {
  const cleaned = rawName
    .replace(/[\r\n\0-\x1f\x7f"\\;/]/g, "_")
    .trim()
    .slice(0, PORTAL_STREAM_MAX_SAFE_FILENAME_LEN) || "download.bin";
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "download.bin";
  const utf8Encoded = encodeURIComponent(cleaned).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return { ascii, utf8Encoded };
}

/**
 * Resolves safe `Content-Type` and optional `Content-Disposition` headers for streamed host files.
 * Strictly allowlists benign inline media/images/PDF/plain text; downgrades active web content
 * (`text/html`, `image/svg+xml`, `application/xhtml+xml`, XML, JS, CSS, etc.) to
 * `application/octet-stream` + `Content-Disposition: attachment` to prevent same-origin XSS.
 */
export function resolveSafeStreamContentHeaders(
  rawMime: string,
  safeName: string,
): { contentType: string; contentDisposition?: string } {
  const baseMime = (rawMime || "").split(";")[0]!.trim().toLowerCase();
  if (SAFE_INLINE_MEDIA_MIME_RE.test(baseMime)) {
    return { contentType: baseMime };
  }
  if (SAFE_INLINE_EXACT_MIMES.has(baseMime)) {
    return {
      contentType: baseMime === "text/plain" ? "text/plain; charset=utf-8" : baseMime,
    };
  }
  const { ascii, utf8Encoded } = sanitizeAttachmentHeaderFilename(safeName);
  return {
    contentType: "application/octet-stream",
    contentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${utf8Encoded}`,
  };
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

/**
 * Parses a single RFC 9110 `Range: bytes=...` header against `totalSize`.
 * Returns `null` when header is empty/absent, `"invalid"` when unsatisfiable/malformed (416),
 * or inclusive `{ start, end }` byte coordinates.
 */
export function parsePortalHttpRange(
  header: string | undefined,
  totalSize: number,
): ParsedByteRange | "invalid" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (!/^bytes=/i.test(trimmed)) return "invalid";
  const spec = trimmed.slice("bytes=".length).trim();
  if (!spec || spec.includes(",") || totalSize <= 0) return "invalid";
  const dash = spec.indexOf("-");
  if (dash < 0) return "invalid";
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return "invalid";
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return {
      start: Math.max(0, totalSize - suffix),
      end: totalSize - 1,
    };
  }

  if (!/^\d+$/.test(startRaw)) return "invalid";
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return "invalid";

  if (!endRaw) {
    return { start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endRaw)) return "invalid";
  const rawEnd = Number(endRaw);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return "invalid";
  return {
    start,
    end: Math.min(totalSize - 1, rawEnd),
  };
}

/** Sanitizes a file path into a safe single URL path segment (no slashes, NULs, control chars, or `..`). */
export function sanitizeStreamFileName(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const base = basename(normalized);
  const cleaned = base
    .replace(/[\0-\x1f\x7f/\\]/g, "_")
    .replace(/\.\.+/g, ".")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "media.bin";
  return cleaned.slice(0, PORTAL_STREAM_MAX_SAFE_FILENAME_LEN);
}

interface PortalStreamSession {
  token: string;
  viewerId: string;
  deviceId: string;
  agent?: string;
  path: string;
  cwd?: string;
  fileTicketToken: string;
  safeName: string;
  mime: string;
  size: number;
  expectedMtime?: number;
  createdAt: number;
  lastAccessAt: number;
  expiresAt: number;
}

interface CachedBlockEntry {
  key: string;
  token: string;
  data: Buffer;
  cachedAt: number;
}

interface InFlightBlock {
  promise: Promise<Buffer>;
  ctrl: AbortController;
  waiters: number;
}

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry: {
        resolve: () => void;
        reject: (err: unknown) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = {
        resolve: () => {
          if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener("abort", entry.onAbort);
          }
          resolve(() => this.release());
        },
        reject,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(makeAbortError());
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

function makeAbortError(): Error {
  const err = new Error("Stream aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");
}

function sendStreamJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": PORTAL_STREAM_SANDBOX_CSP,
    "Referrer-Policy": PORTAL_STREAM_REFERRER_POLICY,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

function sendStreamError(res: ServerResponse, status: number, code: RpcError["code"], message: string): void {
  sendStreamJson(res, status, { error: { code, message } });
}

function mapHostRpcErrorToHttp(err: unknown): { status: number; code: RpcError["code"]; message: string } {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? (rec.code as RpcError["code"]) : "internal";
    const message = typeof rec.message === "string" && rec.message ? rec.message : "宿主机文件读取失败";
    if (code === "not_found") return { status: 404, code, message };
    if (code === "forbidden") return { status: 403, code, message };
    if (code === "bad_request") return { status: 400, code, message };
    if (code === "conflict") return { status: 409, code, message };
    if (code === "offline") return { status: 503, code, message };
    if (code === "timeout") return { status: 504, code, message };
    if (code === "unsupported") return { status: 501, code, message };
    return { status: 502, code, message };
  }
  return { status: 502, code: "internal", message: "宿主机文件读取失败" };
}

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) return null;
    chunks.push(buf);
  }
  if (total === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function waitForWritableDrainOrAbort(
  writable: Writable,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || res.destroyed || writable.destroyed) return Promise.reject(makeAbortError());
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      writable.removeListener("drain", onDrain);
      writable.removeListener("error", onError);
      res.removeListener("close", onClose);
      res.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(makeAbortError());
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      reject(makeAbortError());
    };
    writable.once("drain", onDrain);
    writable.once("error", onError);
    res.once("close", onClose);
    res.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function finishGzipResponse(gzip: Gzip, res: ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed || gzip.destroyed) return Promise.reject(makeAbortError());
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      gzip.removeListener("error", onError);
      res.removeListener("finish", onFinish);
      res.removeListener("close", onClose);
      res.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      if (res.writableFinished) resolve();
      else reject(makeAbortError());
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      reject(makeAbortError());
    };
    gzip.once("error", onError);
    res.once("finish", onFinish);
    res.once("close", onClose);
    res.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    gzip.end();
  });
}

export interface PortalStreamManagerDeps {
  callHost: <M extends RpcMethod>(
    to: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<RpcResult<M>>;
  isHostDevice: (deviceId: string, auth?: Device | "admin") => boolean;
  isHostOnline: (deviceId: string) => boolean;
  isViewerValid: (viewerId: string) => boolean;
  onEvent?: (ev: EventInput) => void;
  now?: () => number;
  sessionTtlMs?: number;
  sessionIdleTtlMs?: number;
  blockBytes?: number;
  maxActiveRequests?: number;
  maxActiveRequestsPerDevice?: number;
  maxCacheBytes?: number;
  maxCacheEntries?: number;
  maxSessions?: number;
  maxSessionsPerDevice?: number;
  maxConcurrentHostReadsPerDevice?: number;
}

export class PortalStreamManager {
  private readonly deps: PortalStreamManagerDeps;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly sessionIdleTtlMs: number;
  private readonly blockBytes: number;
  private readonly maxActiveRequests: number;
  private readonly maxActiveRequestsPerDevice: number;
  private readonly maxCacheBytes: number;
  private readonly maxCacheEntries: number;
  private readonly maxSessions: number;
  private readonly maxSessionsPerDevice: number;
  private readonly maxConcurrentHostReadsPerDevice: number;

  private readonly sessions = new Map<string, PortalStreamSession>();
  private readonly blockCache = new Map<string, CachedBlockEntry>();
  private blockCacheBytes = 0;
  private readonly inFlightBlocks = new Map<string, InFlightBlock>();
  private readonly hostReadSemaphores = new Map<string, AsyncSemaphore>();

  private activeGlobalRequests = 0;
  private readonly activeRequestsByDevice = new Map<string, number>();
  private readonly activeControllers = new Map<AbortController, { deviceId: string; viewerId: string; token: string }>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(deps: PortalStreamManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.sessionTtlMs = deps.sessionTtlMs ?? PORTAL_STREAM_SESSION_TTL_MS;
    this.sessionIdleTtlMs = deps.sessionIdleTtlMs ?? PORTAL_STREAM_SESSION_IDLE_TTL_MS;
    this.blockBytes = deps.blockBytes ?? PORTAL_STREAM_BLOCK_BYTES;
    this.maxActiveRequests = deps.maxActiveRequests ?? PORTAL_STREAM_MAX_ACTIVE_REQUESTS;
    this.maxActiveRequestsPerDevice = deps.maxActiveRequestsPerDevice ?? PORTAL_STREAM_MAX_ACTIVE_REQUESTS_PER_DEVICE;
    this.maxCacheBytes = deps.maxCacheBytes ?? PORTAL_STREAM_CACHE_MAX_BYTES;
    this.maxCacheEntries = deps.maxCacheEntries ?? PORTAL_STREAM_CACHE_MAX_ENTRIES;
    this.maxSessions = deps.maxSessions ?? PORTAL_STREAM_MAX_SESSIONS;
    this.maxSessionsPerDevice = deps.maxSessionsPerDevice ?? PORTAL_STREAM_MAX_SESSIONS_PER_DEVICE;
    this.maxConcurrentHostReadsPerDevice =
      deps.maxConcurrentHostReadsPerDevice ?? PORTAL_STREAM_MAX_CONCURRENT_HOST_READS;

    this.sweepTimer = setInterval(() => this.pruneExpired(), PORTAL_STREAM_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** Diagnostics snapshot for telemetry and deterministic testing. */
  stats(): {
    sessions: number;
    activeRequests: number;
    cacheEntries: number;
    cacheBytes: number;
    inFlightBlocks: number;
  } {
    return {
      sessions: this.sessions.size,
      activeRequests: this.activeGlobalRequests,
      cacheEntries: this.blockCache.size,
      cacheBytes: this.blockCacheBytes,
      inFlightBlocks: this.inFlightBlocks.size,
    };
  }

  /** Immediately revokes all sessions and aborts active streams owned by or targeting `deviceId`. */
  revokeDevice(deviceId: string): void {
    const revokedTokens = new Set<string>();
    for (const [token, session] of this.sessions) {
      if (session.deviceId === deviceId || session.viewerId === deviceId) {
        this.sessions.delete(token);
        revokedTokens.add(token);
      }
    }
    if (revokedTokens.size > 0) {
      this.evictCacheForTokens(revokedTokens);
    }
    for (const [ctrl, meta] of this.activeControllers) {
      if (meta.deviceId === deviceId || meta.viewerId === deviceId || revokedTokens.has(meta.token)) {
        ctrl.abort();
      }
    }
    this.hostReadSemaphores.delete(deviceId);
  }

  close(): void {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const ctrl of this.activeControllers.keys()) {
      ctrl.abort();
    }
    this.activeControllers.clear();
    for (const pending of this.inFlightBlocks.values()) {
      pending.ctrl.abort();
    }
    this.inFlightBlocks.clear();
    this.sessions.clear();
    this.blockCache.clear();
    this.blockCacheBytes = 0;
    this.hostReadSemaphores.clear();
  }

  private pruneExpired(): void {
    const t = this.now();
    const expiredTokens = new Set<string>();
    for (const [token, s] of this.sessions) {
      if (s.expiresAt <= t || t - s.lastAccessAt >= this.sessionIdleTtlMs) {
        this.sessions.delete(token);
        expiredTokens.add(token);
      }
    }
    if (expiredTokens.size > 0) {
      this.evictCacheForTokens(expiredTokens);
    }
    for (const [key, entry] of this.blockCache) {
      if (t - entry.cachedAt >= PORTAL_STREAM_CACHE_TTL_MS || !this.sessions.has(entry.token)) {
        this.blockCache.delete(key);
        this.blockCacheBytes = Math.max(0, this.blockCacheBytes - entry.data.byteLength);
      }
    }
  }

  private evictCacheForTokens(tokens: Set<string>): void {
    for (const [key, entry] of this.blockCache) {
      if (tokens.has(entry.token)) {
        this.blockCache.delete(key);
        this.blockCacheBytes = Math.max(0, this.blockCacheBytes - entry.data.byteLength);
      }
    }
  }

  private getCachedBlock(key: string): Buffer | null {
    const entry = this.blockCache.get(key);
    if (!entry) return null;
    if (this.now() - entry.cachedAt >= PORTAL_STREAM_CACHE_TTL_MS) {
      this.blockCache.delete(key);
      this.blockCacheBytes = Math.max(0, this.blockCacheBytes - entry.data.byteLength);
      return null;
    }
    // Refresh LRU recency.
    this.blockCache.delete(key);
    this.blockCache.set(key, entry);
    return entry.data;
  }

  private putCachedBlock(key: string, token: string, data: Buffer): void {
    if (data.byteLength === 0 || data.byteLength > this.maxCacheBytes) return;
    const prev = this.blockCache.get(key);
    if (prev) {
      this.blockCache.delete(key);
      this.blockCacheBytes = Math.max(0, this.blockCacheBytes - prev.data.byteLength);
    }
    while (
      this.blockCache.size >= this.maxCacheEntries ||
      this.blockCacheBytes + data.byteLength > this.maxCacheBytes
    ) {
      const oldestKey = this.blockCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.blockCache.get(oldestKey);
      this.blockCache.delete(oldestKey);
      if (oldest) {
        this.blockCacheBytes = Math.max(0, this.blockCacheBytes - oldest.data.byteLength);
      }
    }
    this.blockCache.set(key, { key, token, data, cachedAt: this.now() });
    this.blockCacheBytes += data.byteLength;
  }

  private getHostSemaphore(deviceId: string): AsyncSemaphore {
    let sem = this.hostReadSemaphores.get(deviceId);
    if (!sem) {
      sem = new AsyncSemaphore(this.maxConcurrentHostReadsPerDevice);
      this.hostReadSemaphores.set(deviceId, sem);
    }
    return sem;
  }

  private enforceSessionCapacity(deviceId: string): void {
    this.pruneExpired();
    // Evict oldest session for this host if at per-host cap.
    const deviceTokens: string[] = [];
    for (const [token, s] of this.sessions) {
      if (s.deviceId === deviceId) deviceTokens.push(token);
    }
    while (deviceTokens.length >= this.maxSessionsPerDevice) {
      const oldest = deviceTokens.shift();
      if (!oldest) break;
      this.sessions.delete(oldest);
      this.evictCacheForTokens(new Set([oldest]));
    }
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
      this.evictCacheForTokens(new Set([oldest]));
    }
  }

  /** Handles `POST /v1/portal-fs/stream-session` (authenticated viewer/admin). */
  async handleCreateSession(
    req: IncomingMessage,
    res: ServerResponse,
    auth: Device | "admin" | null,
  ): Promise<void> {
    if (req.method !== "POST") {
      sendStreamError(res, 405, "bad_request", "仅支持 POST 请求创建流式会话");
      return;
    }
    if (!auth || (auth !== "admin" && auth.kind !== "viewer")) {
      sendStreamError(res, 401, "unauthorized", "需要手机或桌面端设备令牌");
      return;
    }

    const body = await readBoundedJsonBody(req, PORTAL_STREAM_BODY_MAX_BYTES);
    if (!body) {
      sendStreamError(res, 400, "bad_request", "请求体无效或超出大小限制");
      return;
    }

    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const path = typeof body.path === "string" ? body.path.trim() : "";
    const agent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined;
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;

    if (!deviceId || deviceId.length > PORTAL_STREAM_MAX_DEVICE_ID_LENGTH) {
      sendStreamError(res, 400, "bad_request", "缺少有效的 deviceId");
      return;
    }
    if (!path || path.length > PORTAL_STREAM_MAX_PATH_LENGTH || path.includes("\0") || RAW_TRAVERSAL_RE.test(path)) {
      sendStreamError(res, 400, "bad_request", "文件路径无效或包含非法越界片段");
      return;
    }
    if (agent && (agent.length > PORTAL_STREAM_MAX_AGENT_LENGTH || agent.includes("\0"))) {
      sendStreamError(res, 400, "bad_request", "agent 参数无效");
      return;
    }
    if (cwd && (cwd.length > PORTAL_STREAM_MAX_PATH_LENGTH || cwd.includes("\0") || RAW_TRAVERSAL_RE.test(cwd))) {
      sendStreamError(res, 400, "bad_request", "cwd 参数无效");
      return;
    }
    // Verify deviceId <-> agent ownership when agent carries a `<hostId>/...` prefix.
    if (agent && agent.includes("/")) {
      const agentHostId = agent.slice(0, agent.indexOf("/"));
      if (agentHostId !== deviceId) {
        sendStreamError(res, 403, "forbidden", "agent 归属与目标 deviceId 不一致");
        return;
      }
    }

    if (!this.deps.isHostDevice(deviceId, auth)) {
      sendStreamError(res, 404, "not_found", "目标宿主机不存在");
      return;
    }
    if (!this.deps.isHostOnline(deviceId)) {
      sendStreamError(res, 503, "offline", "这台电脑现在不在线");
      return;
    }

    let ticket: PortalFileTicket;
    try {
      ticket = await this.deps.callHost(
        deviceId,
        "portal.fileTicket",
        {
          ...(agent ? { agent } : {}),
          path,
          ...(cwd ? { cwd } : {}),
        },
        PORTAL_STREAM_TICKET_TIMEOUT_MS,
      );
    } catch (err) {
      const mapped = mapHostRpcErrorToHttp(err);
      sendStreamError(res, mapped.status, mapped.code, mapped.message);
      return;
    }

    if (!ticket || typeof ticket.token !== "string" || !ticket.token) {
      sendStreamError(res, 502, "internal", "宿主机未返回有效的文件票据");
      return;
    }
    if (ticket.isDir) {
      sendStreamError(res, 400, "bad_request", "目录不支持流式播放");
      return;
    }
    if (!Number.isFinite(ticket.size) || ticket.size < 0) {
      sendStreamError(res, 502, "internal", "宿主机返回的文件大小无效");
      return;
    }

    const t = this.now();
    const safeName = sanitizeStreamFileName(ticket.entryPath || path);
    const ticketExpiry = Number.isFinite(ticket.expiresAt) && ticket.expiresAt > t ? ticket.expiresAt : t + this.sessionTtlMs;
    const expiresAt = Math.min(t + this.sessionTtlMs, ticketExpiry);
    const streamToken = randomBytes(PORTAL_STREAM_TOKEN_BYTES).toString("base64url");
    const viewerId = auth === "admin" ? "admin" : auth.id;

    this.enforceSessionCapacity(deviceId);
    const session: PortalStreamSession = {
      token: streamToken,
      viewerId,
      deviceId,
      ...(agent ? { agent } : {}),
      path,
      ...(cwd ? { cwd } : {}),
      fileTicketToken: ticket.token,
      safeName,
      mime: ticket.mime || "application/octet-stream",
      size: Math.floor(ticket.size),
      createdAt: t,
      lastAccessAt: t,
      expiresAt,
    };
    this.sessions.set(streamToken, session);

    this.deps.onEvent?.({
      kind: "portal",
      level: "info",
      ...(auth === "admin" ? {} : { device: auth.id }),
      msg: `minted range stream session for ${deviceId} (${safeName}, ${session.size} bytes)`,
    });

    const payload: RelayPortalStreamSessionResponse = {
      streamUrl: `${RELAY_PORTAL_STREAM_PREFIX}/${streamToken}/${encodeURIComponent(safeName)}`,
      size: session.size,
      mime: session.mime,
      name: safeName,
      expiresAt: session.expiresAt,
    };
    sendStreamJson(res, 200, payload);
  }

  /** Handles `HEAD` / `GET /v1/portal-fs/stream/:streamToken/:fileName` with RFC 9110 Range support. */
  async handleStreamRequest(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    req.socket?.setNoDelay?.(true); res.setHeader("Access-Control-Expose-Headers", PORTAL_STREAM_CORS_EXPOSE_HEADERS);

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendStreamError(res, 405, "bad_request", "仅支持 GET 与 HEAD 请求");
      return;
    }

    const match = STREAM_ROUTE_RE.exec(pathname);
    if (!match) {
      sendStreamError(res, 404, "not_found", "流式播放地址无效");
      return;
    }

    const streamToken = match[1]!;
    let decodedName: string;
    try {
      decodedName = decodeURIComponent(match[2]!);
    } catch {
      sendStreamError(res, 400, "bad_request", "文件名编码无效");
      return;
    }
    if (!decodedName || decodedName.includes("/") || decodedName.includes("\\") || decodedName.includes("\0") || decodedName === "..") {
      sendStreamError(res, 400, "bad_request", "文件名非法");
      return;
    }

    this.pruneExpired();
    const session = this.sessions.get(streamToken);
    const t = this.now();
    if (!session || session.expiresAt <= t || t - session.lastAccessAt >= this.sessionIdleTtlMs) {
      if (session) {
        this.sessions.delete(streamToken);
        this.evictCacheForTokens(new Set([streamToken]));
      }
      sendStreamError(res, 404, "not_found", "流式播放会话不存在或已过期");
      return;
    }

    // Bind token strictly to the exact minted filename segment.
    if (decodedName !== session.safeName) {
      sendStreamError(res, 404, "not_found", "流式文件标识不匹配");
      return;
    }

    if (!this.deps.isViewerValid(session.viewerId)) {
      this.revokeDevice(session.viewerId);
      sendStreamError(res, 401, "unauthorized", "播放会话所属设备权限已失效");
      return;
    }

    if (!this.deps.isHostOnline(session.deviceId)) {
      sendStreamError(res, 503, "offline", "这台电脑现在不在线");
      return;
    }

    session.lastAccessAt = t;

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const parsedRange = parsePortalHttpRange(rangeHeader, session.size);
    if (parsedRange === "invalid") {
      res.writeHead(416, {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${session.size}`,
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": PORTAL_STREAM_SANDBOX_CSP,
        "Referrer-Policy": PORTAL_STREAM_REFERRER_POLICY,
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    const isPartial = parsedRange !== null;
    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange ? parsedRange.end : Math.max(0, session.size - 1);
    const contentLength = session.size === 0 ? 0 : end - start + 1;
    const safeContent = resolveSafeStreamContentHeaders(session.mime, session.safeName);
    const useGzip =
      req.method === "GET" &&
      !isPartial &&
      contentLength >= PORTAL_STREAM_GZIP_MIN_BYTES &&
      acceptsGzipEncoding(req.headers["accept-encoding"]) &&
      isCompressiblePortalStreamFile(session.mime, session.safeName);

    const baseHeaders: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Content-Type": safeContent.contentType,
      ...(useGzip
        ? {
            "Content-Encoding": "gzip",
            Vary: "Accept-Encoding",
          }
        : {
            "Content-Length": String(contentLength),
          }),
      [PORTAL_STREAM_RAW_SIZE_HEADER]: String(session.size),
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": PORTAL_STREAM_SANDBOX_CSP,
      "Referrer-Policy": PORTAL_STREAM_REFERRER_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Expose-Headers": PORTAL_STREAM_CORS_EXPOSE_HEADERS,
      ...(safeContent.contentDisposition ? { "Content-Disposition": safeContent.contentDisposition } : {}),
      ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${session.size}` } : {}),
    };

    if (req.method === "HEAD" || contentLength === 0) {
      res.writeHead(isPartial ? 206 : 200, baseHeaders);
      res.end();
      return;
    }

    // Enforce bounded global and per-device active stream concurrency.
    const currentDeviceActive = this.activeRequestsByDevice.get(session.deviceId) ?? 0;
    if (
      this.activeGlobalRequests >= this.maxActiveRequests ||
      currentDeviceActive >= this.maxActiveRequestsPerDevice
    ) {
      sendStreamError(res, 429, "forbidden", "当前并发流式播放请求过多，请稍后重试");
      return;
    }

    this.activeGlobalRequests += 1;
    this.activeRequestsByDevice.set(session.deviceId, currentDeviceActive + 1);

    const streamCtrl = new AbortController();
    this.activeControllers.set(streamCtrl, {
      deviceId: session.deviceId,
      viewerId: session.viewerId,
      token: session.token,
    });

    const onDisconnect = () => {
      if (!res.writableEnded) {
        streamCtrl.abort();
      }
    };
    const onAborted = () => {
      streamCtrl.abort();
    };
    req.once("aborted", onAborted);
    res.once("close", onDisconnect);
    res.once("error", onAborted);

    let headersSent = false;
    let gzip: Gzip | null = null;
    try {
      let pos = start;
      let blocksSent = 0;
      const pendingPrefetches = new Map<number, Promise<Buffer>>();

      const fillPrefetchWindow = (fromIndex: number, maxLookahead: number): void => {
        if (maxLookahead <= 0 || streamCtrl.signal.aborted) return;
        for (let step = 0; step < maxLookahead; step += 1) {
          const idx = fromIndex + step;
          const blockStart = idx * this.blockBytes;
          if (blockStart > end || streamCtrl.signal.aborted) break;
          if (pendingPrefetches.has(idx)) continue;
          const promise = this.readAlignedBlock(session, idx, streamCtrl.signal);
          // Prevent unhandled rejection if stream aborts before prefetch is awaited.
          promise.catch(() => {});
          pendingPrefetches.set(idx, promise);
        }
      };

      while (pos <= end) {
        if (streamCtrl.signal.aborted || res.destroyed || this.closed) {
          throw makeAbortError();
        }
        const blockIndex = Math.floor(pos / this.blockBytes);
        const blockOffset = blockIndex * this.blockBytes;

        let blockBuf: Buffer;
        const prefetched = pendingPrefetches.get(blockIndex);
        if (prefetched) {
          pendingPrefetches.delete(blockIndex);
          blockBuf = await prefetched;
        } else {
          blockBuf = await this.readAlignedBlock(session, blockIndex, streamCtrl.signal);
        }

        if (streamCtrl.signal.aborted || res.destroyed || this.closed) {
          throw makeAbortError();
        }

        if (!headersSent) {
          headersSent = true;
          res.writeHead(isPartial ? 206 : 200, baseHeaders);
          if (useGzip) {
            gzip = createGzip({ level: PORTAL_STREAM_GZIP_LEVEL });
            gzip.on("error", onAborted);
            gzip.pipe(res);
          }
        }

        const sliceStart = pos - blockOffset;
        const sliceEnd = Math.min(blockBuf.byteLength, end - blockOffset + 1);
        if (sliceStart < 0 || sliceEnd <= sliceStart) {
          throw new Error("宿主机返回分块长度不足，文件可能已变更");
        }

        const slice = blockBuf.subarray(sliceStart, sliceEnd);
        pos += slice.byteLength;
        blocksSent += 1;

        // Kick off bounded parallel lookahead prefetch within the requested range while flushing current bytes.
        // Ramps from 2 blocks on the initial probe chunk to full 4-block parallel lookahead from block #2 onward.
        if (pos <= end) {
          const lookahead =
            blocksSent === 1
              ? Math.min(PORTAL_STREAM_INITIAL_PREFETCH_BLOCKS, PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS)
              : PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS;
          fillPrefetchWindow(blockIndex + 1, lookahead);
        }

        const sink: Writable = gzip ?? res;
        const canContinue = sink.write(slice);
        if (!canContinue && pos <= end) {
          await waitForWritableDrainOrAbort(sink, res, streamCtrl.signal);
        }
      }

      if (gzip) {
        await finishGzipResponse(gzip, res, streamCtrl.signal);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err) {
      if (gzip && !gzip.destroyed) {
        gzip.destroy();
      }
      if (isAbortError(err) || streamCtrl.signal.aborted) {
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        return;
      }
      if (!headersSent && !res.headersSent) {
        const mapped = mapHostRpcErrorToHttp(err);
        sendStreamError(res, mapped.status, mapped.code, mapped.message);
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    } finally {
      if (gzip && !gzip.destroyed && !res.writableFinished) {
        gzip.destroy();
      }
      req.removeListener("aborted", onAborted);
      res.removeListener("close", onDisconnect);
      res.removeListener("error", onAborted);
      this.activeControllers.delete(streamCtrl);
      this.activeGlobalRequests = Math.max(0, this.activeGlobalRequests - 1);
      const cur = this.activeRequestsByDevice.get(session.deviceId) ?? 1;
      if (cur <= 1) this.activeRequestsByDevice.delete(session.deviceId);
      else this.activeRequestsByDevice.set(session.deviceId, cur - 1);
    }
  }

  private async readAlignedBlock(
    session: PortalStreamSession,
    blockIndex: number,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (signal.aborted || this.closed) throw makeAbortError();
    const key = `${session.token}:${blockIndex}`;
    const cached = this.getCachedBlock(key);
    if (cached) return cached;

    let inflight = this.inFlightBlocks.get(key);
    if (!inflight) {
      const blockOffset = blockIndex * this.blockBytes;
      const blockLen = Math.min(this.blockBytes, Math.max(1, session.size - blockOffset));
      const blockCtrl = new AbortController();
      const sem = this.getHostSemaphore(session.deviceId);

      const promise = (async (): Promise<Buffer> => {
        const release = await sem.acquire(blockCtrl.signal);
        try {
          if (blockCtrl.signal.aborted || this.closed) throw makeAbortError();
          const chunk = await this.deps.callHost(
            session.deviceId,
            "files.readChunk",
            {
              ...(session.agent ? { agent: session.agent } : {}),
              path: session.path,
              ...(session.cwd ? { cwd: session.cwd } : {}),
              offset: blockOffset,
              length: blockLen,
            },
            PORTAL_STREAM_CHUNK_TIMEOUT_MS,
            blockCtrl.signal,
          );
          if (blockCtrl.signal.aborted || this.closed) throw makeAbortError();
          if (typeof chunk.size === "number" && chunk.size !== session.size) {
            this.sessions.delete(session.token);
            this.evictCacheForTokens(new Set([session.token]));
            throw Object.assign(new Error("文件大小已变更，请重新打开播放"), { code: "conflict" });
          }
          if (typeof chunk.mtime === "number" && chunk.mtime > 0) {
            if (session.expectedMtime === undefined) {
              session.expectedMtime = chunk.mtime;
            } else if (chunk.mtime !== session.expectedMtime) {
              this.sessions.delete(session.token);
              this.evictCacheForTokens(new Set([session.token]));
              throw Object.assign(new Error("文件已在宿主机更新，请重新打开播放"), { code: "conflict" });
            }
          }
          const buf = Buffer.from(chunk.base64 ?? "", "base64");
          if (buf.byteLength === 0 && blockLen > 0) {
            throw new Error("宿主机返回空分块");
          }
          if (this.sessions.has(session.token)) {
            this.putCachedBlock(key, session.token, buf);
          }
          return buf;
        } finally {
          release();
        }
      })().finally(() => {
        if (this.inFlightBlocks.get(key)?.promise === promise) {
          this.inFlightBlocks.delete(key);
        }
      });

      // Prevent unhandled rejections if all waiters abort before settlement.
      promise.catch(() => {});

      inflight = { promise, ctrl: blockCtrl, waiters: 0 };
      this.inFlightBlocks.set(key, inflight);
    }

    inflight.waiters += 1;
    const activeInflight = inflight;
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        activeInflight.waiters = Math.max(0, activeInflight.waiters - 1);
        if (activeInflight.waiters === 0) {
          activeInflight.ctrl.abort();
        }
        reject(makeAbortError());
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      activeInflight.promise.then(
        (buf) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          activeInflight.waiters = Math.max(0, activeInflight.waiters - 1);
          resolve(buf);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          activeInflight.waiters = Math.max(0, activeInflight.waiters - 1);
          reject(err);
        },
      );
    });
  }
}

export { RELAY_PORTAL_STREAM_PREFIX, RELAY_PORTAL_STREAM_SESSION_PATH };
