import { resolveRelaySubpathUrl } from "../../../../packages/protocol/src/public/viewer.ts";

export const MOBILE_PORTAL_FS_PREFIX = "/v1/portal-fs";
export const MOBILE_RELAY_MEDIA_STREAM_SESSION_PATH = "/v1/portal-fs/stream-session";
export const MOBILE_DIRECT_PING_PATH = "/v1/direct-ping";
export const MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES = 16 * 1024 * 1024;
export const MOBILE_RELAY_MEDIA_MAX_BYTES = 128 * 1024 * 1024;
export const MOBILE_RELAY_MEDIA_CHUNK_BYTES = 512 * 1024;
/** Bounded parallel chunk workers for resilient non-LAN fallback downloads. */
export const MOBILE_RELAY_MEDIA_CONCURRENCY = 4;
/** Minimum chunk size (64 KiB) after adaptive downgrade under transient 403/timeout pressure. */
export const MOBILE_RELAY_MEDIA_CHUNK_MIN_BYTES = 64 * 1024;
/** Maximum chunk size (2 MiB) matching hostd's `CHUNK_MAX_BYTES` limit. */
export const MOBILE_RELAY_MEDIA_CHUNK_MAX_BYTES = 2 * 1024 * 1024;
/** Adaptive downgrade ladder when a chunk encounters 403/413/429/timeout. */
export const MOBILE_RELAY_MEDIA_DOWNGRADE_STEPS = [512 * 1024, 256 * 1024, 128 * 1024, 64 * 1024] as const;
/** Maximum retry attempts per chunk with exponential backoff. */
export const MOBILE_RELAY_MEDIA_CHUNK_MAX_RETRIES = 4;
/** Base exponential backoff delay (ms) between chunk retries. */
export const MOBILE_RELAY_MEDIA_RETRY_BASE_MS = 120;
/** Maximum exponential backoff delay (ms) between chunk retries. */
export const MOBILE_RELAY_MEDIA_RETRY_MAX_MS = 1_500;
/** Timeout (ms) for `POST /v1/portal-fs/stream-session` handshake with Relay. */
export const MOBILE_RELAY_STREAM_SESSION_TIMEOUT_MS = 10_000;

export const MOBILE_VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg)$/i;
export const MOBILE_AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|flac|ogg|oga|opus|wma)$/i;
const MOBILE_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)$/i;
const PREFIX_TAG_RE = /^(?:\[(?:Image|Video|Audio|File|Attachment|图片|视频|音频|文件)\s*#?\d*\]\s*)+/i;
const VIDEO_PLACEHOLDER_RE = /^\[(?:Video|video|视频)\s*#?\d*\]$/i;
const AUDIO_PLACEHOLDER_RE = /^\[(?:Audio|audio|音频)\s*#?\d*\]$/i;

export interface MobileVideoAttachment {
  raw: string;
  path: string;
  name: string;
  ext: string;
}
export type MobileAudioAttachment = MobileVideoAttachment;
export interface MobileClassifiedAttachments {
  videos: MobileVideoAttachment[];
  audios: MobileAudioAttachment[];
  images: string[];
  others: string[];
}

export interface MobileDirectEndpoint {
  addr: string;
  port: number;
}

export interface MobilePortalMediaTicket {
  token: string;
  entryPath?: string;
  port?: number | null;
  addrs?: readonly string[];
  isDir?: boolean;
  mime?: string;
  size?: number;
}

export interface MobileRelayReadChunkResult {
  path: string;
  size: number;
  mtime: number;
  offset: number;
  bytes: number;
  eof: boolean;
  mime: string;
  base64: string;
}

export interface MobileRelayMediaProgress {
  loadedBytes: number;
  totalBytes: number;
  chunksLoaded: number;
}

export interface MobileRelayMediaStreamSession {
  streamUrl: string;
  size: number;
  mime: string;
  name: string;
  expiresAt: number;
}

export type MobileRelayStreamSessionResult =
  | { status: "ok"; session: MobileRelayMediaStreamSession }
  | { status: "unsupported" }
  | { status: "error"; message: string };

export type MobileMediaStreamSource = "direct" | "relay-stream" | "relay-cache";

export interface ResolvedMobileMediaStream {
  streamUrl: string | null;
  source: MobileMediaStreamSource;
  size?: number;
  mime?: string;
  expiresAt?: number;
  fallbackReason?: "legacy_relay" | "relay_stream_error";
}

const URL_SCHEME_RE = /^(?:https?:\/\/|blob:|data:|pocket-local:\/\/)/i;
const MOBILE_GLOB_OR_TEMPLATE_RE = /[*?{}<>]|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{)/;
const MOBILE_ELLIPSIS_ANYWHERE_RE = /\.{3,}|…/;
const MOBILE_RANGE_PSEUDO_PATH_RE =
  /(?:\d+\.\.(?:[A-Za-z_-]*\d+)|(?:^|[^A-Za-z0-9])[A-Za-z]\.\.[A-Za-z](?=[^A-Za-z0-9]|$))/;
const MOBILE_DEVICE_PATH_RE =
  /^\/(?:data\/local\/tmp|data\/data|data\/user|sdcard|storage\/emulated|storage\/self|mnt\/sdcard)(?:\/|$)/i;
const MOBILE_API_ROUTE_RE = /^\/(?:v\d+|api)\//i;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  wma: "audio/x-ms-wma",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4v: "video/x-m4v",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
};

/** Extracts a clean local path from a chat attachment line. */
export function cleanMobileAttachmentLine(line: string): string {
  const unwrapped = line
    .trim()
    .replace(PREFIX_TAG_RE, "")
    .replace(/^@/, "")
    .replace(/^["'`<]+|["'`>]+$/g, "")
    .trim();
  let withoutUrlQueryOrHash = unwrapped;
  if (URL_SCHEME_RE.test(unwrapped)) {
    withoutUrlQueryOrHash = unwrapped.replace(/[?#].*$/, "");
  } else if (/^file:\/\//i.test(unwrapped)) {
    if (
      !MOBILE_VIDEO_EXT_RE.test(unwrapped) &&
      !MOBILE_AUDIO_EXT_RE.test(unwrapped) &&
      !MOBILE_IMAGE_EXT_RE.test(unwrapped)
    ) {
      const stripped = unwrapped.replace(/[?#].*$/, "");
      if (
        MOBILE_VIDEO_EXT_RE.test(stripped) ||
        MOBILE_AUDIO_EXT_RE.test(stripped) ||
        MOBILE_IMAGE_EXT_RE.test(stripped)
      ) {
        withoutUrlQueryOrHash = stripped;
      }
    }
  }
  if (/^file:\/\//i.test(withoutUrlQueryOrHash)) {
    let body = withoutUrlQueryOrHash.slice("file://".length);
    if (/^localhost\//i.test(body)) body = body.slice("localhost".length);
    try {
      body = decodeURIComponent(body);
    } catch {
      // Keep raw string when percent-encoding is malformed.
    }
    if (/^\/[A-Za-z]:(?:\/|\\|$)/.test(body)) {
      body = body.slice(1);
    }
    return body.trim();
  }
  return withoutUrlQueryOrHash.trim();
}

/**
 * True when a media target is a non-existent pseudo-path (shell glob/template, ellipsis,
 * numeric/alpha `..` range such as `01..08.jpg`, Android device path, or `/v1/` / `/api/` route).
 */
export function isPseudoMediaPath(target: string): boolean {
  const cleaned = cleanMobileAttachmentLine(target);
  if (!cleaned) return true;
  return (
    MOBILE_GLOB_OR_TEMPLATE_RE.test(cleaned) ||
    MOBILE_ELLIPSIS_ANYWHERE_RE.test(cleaned) ||
    MOBILE_RANGE_PSEUDO_PATH_RE.test(cleaned) ||
    MOBILE_DEVICE_PATH_RE.test(cleaned) ||
    MOBILE_API_ROUTE_RE.test(cleaned)
  );
}

/** True when a file path or attachment line points to a supported video file. */
export function isMobileVideoPath(raw: string): boolean {
  const cleaned = cleanMobileAttachmentLine(raw);
  return Boolean(cleaned && MOBILE_VIDEO_EXT_RE.test(cleaned) && !isPseudoMediaPath(cleaned));
}

/** True when a file path or attachment line points to a supported audio file. */
export function isMobileAudioPath(raw: string): boolean {
  const cleaned = cleanMobileAttachmentLine(raw);
  return Boolean(cleaned && MOBILE_AUDIO_EXT_RE.test(cleaned) && !isPseudoMediaPath(cleaned));
}

/** True when a file path or attachment line points to a supported video or audio file. */
export function isMobileStreamableMediaPath(raw: string): boolean {
  return isMobileVideoPath(raw) || isMobileAudioPath(raw);
}

/** Extracts video metadata from an attachment line, or `null` if it is not a video path. */
export function extractMobileVideoAttachment(line: string): MobileVideoAttachment | null {
  const cleaned = cleanMobileAttachmentLine(line);
  if (!cleaned || !MOBILE_VIDEO_EXT_RE.test(cleaned) || isPseudoMediaPath(cleaned)) return null;
  const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
  const extMatch = /\.([a-z0-9]+)$/i.exec(name);
  return {
    raw: line,
    path: cleaned,
    name,
    ext: (extMatch?.[1] ?? "VIDEO").toUpperCase(),
  };
}

/** Extracts audio metadata from an attachment line, or `null` if it is not an audio path. */
export function extractMobileAudioAttachment(line: string): MobileAudioAttachment | null {
  const cleaned = cleanMobileAttachmentLine(line);
  if (!cleaned || !MOBILE_AUDIO_EXT_RE.test(cleaned) || isPseudoMediaPath(cleaned)) return null;
  const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
  const extMatch = /\.([a-z0-9]+)$/i.exec(name);
  return {
    raw: line,
    path: cleaned,
    name,
    ext: (extMatch?.[1] ?? "AUDIO").toUpperCase(),
  };
}

/** Classifies trailing chat attachment lines into video cards, audio cards, image chips, and generic files. */
export function classifyMobileAttachmentLines(lines: readonly string[]): MobileClassifiedAttachments {
  const videos: MobileVideoAttachment[] = [];
  const audios: MobileAudioAttachment[] = [];
  const images: string[] = [];
  const others: string[] = [];
  const seenVideoPaths = new Set<string>();
  const seenAudioPaths = new Set<string>();

  for (const line of lines) {
    const vid = extractMobileVideoAttachment(line);
    if (vid) {
      if (!seenVideoPaths.has(vid.path)) {
        seenVideoPaths.add(vid.path);
        videos.push(vid);
      }
      continue;
    }
    const aud = extractMobileAudioAttachment(line);
    if (aud) {
      if (!seenAudioPaths.has(aud.path)) {
        seenAudioPaths.add(aud.path);
        audios.push(aud);
      }
      continue;
    }
    const cleaned = cleanMobileAttachmentLine(line);
    if (
      (MOBILE_IMAGE_EXT_RE.test(cleaned) && !isPseudoMediaPath(cleaned)) ||
      /^\[(?:Image|image|图片)\s*#?\d*\]$/i.test(line.trim())
    ) {
      images.push(line);
    } else if (VIDEO_PLACEHOLDER_RE.test(line.trim()) || AUDIO_PLACEHOLDER_RE.test(line.trim())) {
      // Placeholder tags are suppressed when real media paths are present; filtered below.
      others.push(line);
    } else {
      others.push(line);
    }
  }

  const filteredOthers = others.filter((l) => {
    const trimmed = l.trim();
    if (videos.length > 0 && VIDEO_PLACEHOLDER_RE.test(trimmed)) return false;
    if (audios.length > 0 && AUDIO_PLACEHOLDER_RE.test(trimmed)) return false;
    return true;
  });

  return {
    videos,
    audios,
    images,
    others: filteredOthers,
  };
}

/** Encodes a relative path for portal direct-HTTP streaming URLs without encoding `/` separators. */
function encodeRelSegments(rel: string): string {
  return rel
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/** Builds a Range-streamable direct HTTP media URL from an active host endpoint and `portal.fileTicket`. */
export function buildMobileDirectStreamUrl(
  endpoint: MobileDirectEndpoint | null | undefined,
  ticket: { token: string; entryPath?: string } | null | undefined,
  prefix = MOBILE_PORTAL_FS_PREFIX,
): string | null {
  if (!endpoint || !ticket?.token || endpoint.port <= 0) return null;
  const rawAddr = endpoint.addr.trim();
  if (!rawAddr || rawAddr.startsWith("webrtc:")) return null;
  const bare = rawAddr.startsWith("[") && rawAddr.endsWith("]") ? rawAddr.slice(1, -1) : rawAddr;
  const host = bare.includes(":") ? `[${bare}]` : bare;
  const entry = ticket.entryPath ? `/${encodeRelSegments(ticket.entryPath)}` : "";
  return `http://${host}:${endpoint.port}${prefix}/${encodeURIComponent(ticket.token)}${entry}`;
}

function directAddrPriority(addr: string, preferredAddr?: string | null): number {
  const bare = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const prefBare = preferredAddr?.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (prefBare && bare === prefBare) return 0;
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(bare)) return 1;
  const ts = /^100\.(\d+)\.\d+\.\d+$/.exec(bare);
  if (ts && Number(ts[1]) >= 64 && Number(ts[1]) <= 127) return 2;
  if (bare.startsWith("fd7a:115c:a1e0:")) return 3;
  if (bare === "127.0.0.1" || bare === "::1" || bare === "localhost") return 4;
  if (bare.startsWith("fe80:")) return 9;
  return 5;
}

/** Collects deduplicated, priority-ordered direct HTTP endpoints from active endpoint + `ticket.addrs`. */
export function collectMobileDirectCandidateAddrs(
  endpoint: MobileDirectEndpoint | null | undefined,
  ticket: Pick<MobilePortalMediaTicket, "port" | "addrs"> | null | undefined,
): MobileDirectEndpoint[] {
  const candidates: MobileDirectEndpoint[] = [];
  const seen = new Set<string>();

  const pushCandidate = (addr: string, port: number) => {
    const clean = addr.trim();
    if (!clean || clean.startsWith("webrtc:") || !Number.isFinite(port) || port <= 0) return;
    const bare = (clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean).toLowerCase();
    const key = `${bare}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ addr: clean, port });
  };

  if (endpoint) {
    pushCandidate(endpoint.addr, endpoint.port);
  }

  const ticketPort = ticket?.port ?? 0;
  if (ticketPort > 0 && Array.isArray(ticket?.addrs)) {
    const sorted = [...ticket.addrs]
      .map((a) => a.trim())
      .filter((a) => Boolean(a) && !a.startsWith("webrtc:"))
      .sort((a, b) => directAddrPriority(a, endpoint?.addr) - directAddrPriority(b, endpoint?.addr));
    for (const addr of sorted) {
      pushCandidate(addr, ticketPort);
    }
  }

  return candidates;
}

/**
 * Concurrently probes direct HTTP stream URLs across the active endpoint and `ticket.addrs`.
 * Triggers `onMissingEndpoint()` when `endpoint` is null so same-LAN reconnecting phones kick off
 * direct-link recovery while still racing `ticket.addrs` for an instant `streamUrl`.
 */
export async function resolveMobileDirectMediaStreamUrl(options: {
  endpoint: MobileDirectEndpoint | null | undefined;
  ticket: MobilePortalMediaTicket | null | undefined;
  prefix?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onMissingEndpoint?: () => void;
}): Promise<string | null> {
  const {
    endpoint,
    ticket,
    prefix = MOBILE_PORTAL_FS_PREFIX,
    timeoutMs = 1500,
    signal,
    fetchFn = fetch,
    onMissingEndpoint,
  } = options;

  if (!ticket?.token || ticket.isDir) return null;
  if (!endpoint) {
    try {
      onMissingEndpoint?.();
    } catch {
      // Ignore direct reconnect trigger failures; HTTP probe proceeds independently.
    }
  }
  if (signal?.aborted) return null;

  const candidates = collectMobileDirectCandidateAddrs(endpoint, ticket);
  if (candidates.length === 0) return null;

  const probeTargets: { streamUrl: string; ctrl: AbortController | null }[] = [];
  for (const cand of candidates) {
    const streamUrl = buildMobileDirectStreamUrl(cand, ticket, prefix);
    if (!streamUrl) continue;
    probeTargets.push({
      streamUrl,
      ctrl: typeof AbortController !== "undefined" ? new AbortController() : null,
    });
  }
  if (probeTargets.length === 0) return null;

  const abortAllProbes = () => {
    for (const t of probeTargets) {
      try {
        t.ctrl?.abort();
      } catch {
        // ignore abort errors
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const onParentAbort = () => abortAllProbes();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    return await new Promise<string | null>((resolve) => {
      let settled = false;
      let remaining = probeTargets.length;

      const finish = (url: string | null) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        abortAllProbes();
        resolve(url);
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(null), timeoutMs);
      }

      for (const target of probeTargets) {
        void Promise.resolve(
          fetchFn(target.streamUrl, {
            method: "HEAD",
            ...(target.ctrl ? { signal: target.ctrl.signal } : {}),
          }),
        )
          .then((res) => {
            if (settled) return;
            if (res && res.ok) {
              finish(target.streamUrl);
              return;
            }
            remaining -= 1;
            if (remaining <= 0) finish(null);
          })
          .catch(() => {
            if (settled) return;
            remaining -= 1;
            if (remaining <= 0) finish(null);
          });
      }
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
    abortAllProbes();
  }
}

/** Normalizes a MIME string or infers a clean media MIME type from the file path extension. */
export function inferMobileMediaMime(path: string, fallbackMime?: string | null): string {
  const baseMime = fallbackMime?.split(";")[0]?.trim().toLowerCase();
  if (baseMime && baseMime !== "application/octet-stream" && (baseMime.startsWith("audio/") || baseMime.startsWith("video/"))) {
    return baseMime;
  }
  const cleanPath = cleanMobileAttachmentLine(path);
  const extMatch = /\.([a-z0-9]+)$/i.exec(cleanPath);
  const ext = extMatch?.[1]?.toLowerCase() ?? "";
  return MEDIA_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Deterministic cache key per device, path, and reported size. */
export function buildMobileMediaCacheKey(deviceId: string, path: string, size: number): string {
  const safeSize = Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0;
  return `${deviceId}\u0000${path}\u0000${safeSize}`;
}

/** Whether non-LAN media should start safe auto-load over Relay without waiting for an extra tap. */
export function shouldAutoLoadMobileMediaViaRelay(input: {
  streamUrl: string | null;
  isAudio: boolean;
  isVideo: boolean;
  size: number;
  hasNativeCache: boolean;
}): boolean {
  if (input.streamUrl !== null) return false;
  if (!input.hasNativeCache) return false;
  if (!input.isAudio && !input.isVideo) return false;
  if (!Number.isFinite(input.size) || input.size < 0 || input.size > MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES) {
    return false;
  }
  return true;
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function defaultMediaSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isNonRetryableMediaChunkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown; status?: unknown };
  if (rec.name === "AbortError") return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  if (code === "not_found" || code === "bad_request" || code === "conflict" || code === "forbidden") return true;
  const status = typeof rec.status === "number" ? rec.status : NaN;
  return status === 404 || status === 400 || status === 409;
}

function shouldDowngradeMediaChunk(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  const status = typeof rec.status === "number" ? rec.status : NaN;
  if (status === 403 || status === 413 || status === 429 || status === 504) return true;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  if (code === "timeout" || code === "payload_too_large" || code === "rate_limited") return true;
  const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
  return msg.includes("403") || msg.includes("timeout") || msg.includes("超时");
}

function nextDowngradedChunkBytes(currentBytes: number): number | null {
  for (const step of MOBILE_RELAY_MEDIA_DOWNGRADE_STEPS) {
    if (step < currentBytes) return step;
  }
  return null;
}

function mergeCoveredIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length <= 1) return intervals.slice();
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function normalizeRelayHttpBase(server: string | null | undefined): string | null {
  if (!server) return null;
  const trimmed = server.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

/**
 * Requests a short-lived opaque HTTP Range streaming URL from Relay (`POST /v1/portal-fs/stream-session`).
 * Returns `{ status: "unsupported" }` when talking to an older Relay (`404`/`405`/`501`) so callers
 * can smoothly fall back to chunked local caching. Never puts the viewer Bearer token in the stream URL.
 */
export async function requestMobileRelayMediaStreamSession(options: {
  server: string | null | undefined;
  token: string | null | undefined;
  deviceId: string;
  agent?: string;
  path: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<MobileRelayStreamSessionResult> {
  const {
    server,
    token,
    deviceId,
    agent,
    path,
    cwd,
    timeoutMs = MOBILE_RELAY_STREAM_SESSION_TIMEOUT_MS,
    signal,
    fetchFn = fetch,
  } = options;

  const base = normalizeRelayHttpBase(server);
  const cleanToken = token?.trim();
  if (!base || !cleanToken || !deviceId || !path) {
    return { status: "unsupported" };
  }
  if (signal?.aborted) throw makeAbortError();

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const onParentAbort = () => ctrl?.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (ctrl && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }

  try {
    const res = await fetchFn(`${base}${MOBILE_RELAY_MEDIA_STREAM_SESSION_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cleanToken}`,
      },
      body: JSON.stringify({
        deviceId,
        ...(agent ? { agent } : {}),
        path,
        ...(cwd ? { cwd } : {}),
      }),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { status: "unsupported" };
    }

    const body = (await res.json().catch(() => null)) as {
      streamUrl?: unknown;
      size?: unknown;
      mime?: unknown;
      name?: unknown;
      expiresAt?: unknown;
      error?: { message?: unknown };
    } | null;

    if (!res.ok) {
      const msg = typeof body?.error?.message === "string" && body.error.message
        ? body.error.message
        : `HTTP ${res.status}`;
      return { status: "error", message: msg };
    }

    if (typeof body?.streamUrl !== "string" || !body.streamUrl.trim()) {
      return { status: "error", message: "中继未返回有效的流式播放地址" };
    }

    const absStreamUrl = resolveRelaySubpathUrl(base, body.streamUrl);
    // Defense-in-depth: stream URL must stay same-origin and NEVER contain the caller's Bearer token.
    if (!absStreamUrl || absStreamUrl.includes(cleanToken)) {
      return { status: "error", message: "中继流式地址安全校验失败" };
    }

    return {
      status: "ok",
      session: {
        streamUrl: absStreamUrl,
        size: typeof body.size === "number" && Number.isFinite(body.size) && body.size >= 0 ? Math.floor(body.size) : 0,
        mime: typeof body.mime === "string" && body.mime ? body.mime : inferMobileMediaMime(path),
        name: typeof body.name === "string" && body.name ? body.name : path.split(/[\\/]/).filter(Boolean).pop() || "media",
        expiresAt: typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt) ? body.expiresAt : 0,
      },
    };
  } catch (err) {
    if (signal?.aborted) throw makeAbortError();
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "error", message: msg || "无法建立中继流式播放会话" };
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Resolves the best streaming transport for mobile audio/video playback:
 * 1) LAN/VPN direct P2P HTTP Range URL when reachable;
 * 2) Authenticated Relay Range streaming session (`POST /v1/portal-fs/stream-session`, supporting >128 MB & Seek);
 * 3) Graceful fallback to concurrent Relay chunk caching (`source: "relay-cache"`) on legacy Relays (404/405/501).
 */
export async function resolveMobileMediaStreamSource(options: {
  endpoint: MobileDirectEndpoint | null | undefined;
  ticket: MobilePortalMediaTicket | null | undefined;
  server: string | null | undefined;
  token: string | null | undefined;
  deviceId: string;
  agent?: string;
  path: string;
  cwd?: string;
  prefix?: string;
  directTimeoutMs?: number;
  relayTimeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onMissingEndpoint?: () => void;
}): Promise<ResolvedMobileMediaStream> {
  const directUrl = await resolveMobileDirectMediaStreamUrl({
    endpoint: options.endpoint,
    ticket: options.ticket,
    prefix: options.prefix,
    timeoutMs: options.directTimeoutMs,
    signal: options.signal,
    fetchFn: options.fetchFn,
    onMissingEndpoint: options.onMissingEndpoint,
  });
  if (directUrl) {
    return {
      streamUrl: directUrl,
      source: "direct",
      ...(typeof options.ticket?.size === "number" ? { size: options.ticket.size } : {}),
      ...(options.ticket?.mime ? { mime: options.ticket.mime } : {}),
    };
  }
  if (options.signal?.aborted) throw makeAbortError();

  const relayRes = await requestMobileRelayMediaStreamSession({
    server: options.server,
    token: options.token,
    deviceId: options.deviceId,
    agent: options.agent,
    path: options.path,
    cwd: options.cwd,
    timeoutMs: options.relayTimeoutMs,
    signal: options.signal,
    fetchFn: options.fetchFn,
  });
  if (relayRes.status === "ok") {
    return {
      streamUrl: relayRes.session.streamUrl,
      source: "relay-stream",
      size: relayRes.session.size,
      mime: relayRes.session.mime,
      expiresAt: relayRes.session.expiresAt,
    };
  }
  return {
    streamUrl: null,
    source: "relay-cache",
    fallbackReason: relayRes.status === "unsupported" ? "legacy_relay" : "relay_stream_error",
  };
}

/**
 * Pulls a remote media file via bounded concurrent `files.readChunk` workers with exponential
 * backoff retry, adaptive chunk-size downgrade, serialized offset-accurate disk writes,
 * immediate AbortSignal cancellation, and zero-hole integrity verification before atomic commit.
 */
export async function fetchMobileMediaViaRelayChunks(options: {
  readChunk: (params: { offset: number; length: number }) => Promise<MobileRelayReadChunkResult>;
  writeChunk: (offset: number, base64: string, truncate: boolean) => Promise<void>;
  commitFile: (expectedSize: number) => Promise<string>;
  chunkBytes?: number;
  maxBytes?: number;
  expectedSize?: number;
  concurrency?: number;
  maxRetriesPerChunk?: number;
  baseRetryDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (progress: MobileRelayMediaProgress) => void;
  /** Optional WebRTC `hp-get` fast-path hook tried before falling back to Relay chunks. */
  rtcStreamToCache?: () => Promise<{ cachedName: string; size: number; mime: string } | null>;
}): Promise<{ cachedName: string; size: number; mime: string; mtime: number; peakInFlight: number; retries: number }> {
  const {
    readChunk, writeChunk, commitFile, chunkBytes = MOBILE_RELAY_MEDIA_CHUNK_BYTES,
    maxBytes = MOBILE_RELAY_MEDIA_MAX_BYTES, expectedSize, concurrency = MOBILE_RELAY_MEDIA_CONCURRENCY,
    maxRetriesPerChunk = MOBILE_RELAY_MEDIA_CHUNK_MAX_RETRIES, baseRetryDelayMs = MOBILE_RELAY_MEDIA_RETRY_BASE_MS,
    signal, sleep = defaultMediaSleep, onProgress, rtcStreamToCache,
  } = options;

  if (signal?.aborted) throw makeAbortError();
  if (expectedSize !== undefined && expectedSize > maxBytes) {
    throw new Error(`文件超过中继缓存上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  if (rtcStreamToCache) {
    const rtcHit = await rtcStreamToCache().catch(() => null);
    if (rtcHit) return { ...rtcHit, mtime: 0, peakInFlight: 1, retries: 0 };
    if (signal?.aborted) throw makeAbortError();
  }

  const reqLen = Math.min(
    MOBILE_RELAY_MEDIA_CHUNK_MAX_BYTES,
    Math.max(MOBILE_RELAY_MEDIA_CHUNK_MIN_BYTES, Math.floor(chunkBytes)),
  );
  const workerCount = Math.max(1, Math.min(MOBILE_RELAY_MEDIA_CONCURRENCY * 2, Math.floor(concurrency)));

  const internalCtrl = new AbortController();
  const onParentAbort = () => internalCtrl.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const combinedSignal = internalCtrl.signal;

  let writeChain = Promise.resolve();
  let hasTruncated = false;
  const enqueueWrite = (offset: number, base64: string): Promise<void> => {
    const run = writeChain.then(async () => {
      if (combinedSignal.aborted) throw makeAbortError();
      const truncate = !hasTruncated;
      hasTruncated = true;
      await writeChunk(offset, base64, truncate);
    });
    writeChain = run.catch(() => {});
    return run;
  };

  let observedSize: number | null =
    expectedSize !== undefined && Number.isFinite(expectedSize) && expectedSize >= 0
      ? Math.floor(expectedSize)
      : null;
  let observedMtime: number | null = null;
  let mime = "application/octet-stream";
  let loadedBytes = 0;
  let chunksLoaded = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let retries = 0;
  const coveredIntervals: Array<[number, number]> = [];
  const queue: Array<{ offset: number; length: number }> = [];

  const readChunkWithRetry = async (
    taskOffset: number,
    taskLength: number,
  ): Promise<{ chunk: MobileRelayReadChunkResult; requestedLength: number }> => {
    let curLen = taskLength;
    let attempt = 0;
    while (true) {
      if (combinedSignal.aborted) throw makeAbortError();
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const chunk = await readChunk({ offset: taskOffset, length: curLen });
        return { chunk, requestedLength: curLen };
      } catch (err) {
        if (combinedSignal.aborted) throw makeAbortError();
        if (isNonRetryableMediaChunkError(err) || attempt >= maxRetriesPerChunk) {
          throw err;
        }
        retries += 1;
        attempt += 1;
        if (shouldDowngradeMediaChunk(err)) {
          const smaller = nextDowngradedChunkBytes(curLen);
          if (smaller !== null) curLen = smaller;
        }
        const delayMs = Math.min(
          MOBILE_RELAY_MEDIA_RETRY_MAX_MS,
          Math.max(0, Math.round(baseRetryDelayMs * Math.pow(2, attempt - 1))),
        );
        await sleep(delayMs, combinedSignal);
      } finally {
        inFlight -= 1;
      }
    }
  };

  try {
    // If size is unknown or zero, probe offset 0 first to discover authoritative total size.
    if (observedSize === null || observedSize === 0) {
      const { chunk } = await readChunkWithRetry(0, reqLen);
      if (combinedSignal.aborted) throw makeAbortError();
      if (chunk.size > maxBytes) {
        throw new Error(`文件超过中继缓存上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
      }
      observedSize = Math.max(0, Math.floor(chunk.size ?? 0));
      observedMtime = chunk.mtime;
      if (chunk.mime) mime = chunk.mime;

      if (observedSize === 0) {
        await enqueueWrite(0, "");
        onProgress?.({ loadedBytes: 0, totalBytes: 0, chunksLoaded: 1 });
        const cachedName = await commitFile(0);
        return { cachedName, size: 0, mime, mtime: observedMtime ?? 0, peakInFlight, retries };
      }

      if (!chunk.eof && (chunk.bytes <= 0 || !chunk.base64)) {
        throw new Error("中继分片读取提前中断，请重试");
      }
      await enqueueWrite(chunk.offset, chunk.base64 ?? "");
      coveredIntervals.push([chunk.offset, chunk.offset + chunk.bytes]);
      loadedBytes += chunk.bytes;
      chunksLoaded += 1;
      onProgress?.({ loadedBytes, totalBytes: observedSize, chunksLoaded });

      for (let off = chunk.offset + chunk.bytes; off < observedSize; off += reqLen) {
        queue.push({ offset: off, length: Math.min(reqLen, observedSize - off) });
      }
    } else {
      for (let off = 0; off < observedSize; off += reqLen) {
        queue.push({ offset: off, length: Math.min(reqLen, observedSize - off) });
      }
    }

    let firstError: unknown = null;

    const worker = async () => {
      while (queue.length > 0) {
        if (combinedSignal.aborted || firstError) return;
        const task = queue.shift();
        if (!task) return;
        try {
          const { chunk } = await readChunkWithRetry(task.offset, task.length);
          if (combinedSignal.aborted || firstError) return;

          if (chunk.size > maxBytes) {
            throw new Error(`文件超过中继缓存上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
          }
          if (observedSize !== null && chunk.size !== observedSize) {
            throw Object.assign(new Error("下载期间文件大小已变更，请重试"), { code: "conflict" });
          }
          if (observedMtime === null) {
            observedMtime = chunk.mtime;
          } else if (chunk.mtime && observedMtime && chunk.mtime !== observedMtime) {
            throw Object.assign(new Error("下载期间文件已修改，请重试"), { code: "conflict" });
          }
          if (chunk.mime) mime = chunk.mime;

          if (chunk.offset !== task.offset) {
            throw new Error("中继分片偏移不一致，已中止下载");
          }
          if (!chunk.eof && (chunk.bytes <= 0 || !chunk.base64)) {
            throw new Error("中继分片读取提前中断，请重试");
          }

          await enqueueWrite(chunk.offset, chunk.base64 ?? "");
          if (combinedSignal.aborted || firstError) return;

          coveredIntervals.push([chunk.offset, chunk.offset + chunk.bytes]);
          loadedBytes += chunk.bytes;
          chunksLoaded += 1;

          // If chunk size downgraded or host returned a shorter slice, enqueue the uncovered tail.
          const coveredEnd = task.offset + chunk.bytes;
          const taskEnd = task.offset + task.length;
          if (coveredEnd < taskEnd && !chunk.eof) {
            queue.unshift({ offset: coveredEnd, length: taskEnd - coveredEnd });
          }

          onProgress?.({
            loadedBytes: Math.min(loadedBytes, observedSize ?? loadedBytes),
            totalBytes: observedSize ?? loadedBytes,
            chunksLoaded,
          });
        } catch (err) {
          if (!firstError) {
            firstError = err;
            internalCtrl.abort();
          }
          return;
        }
      }
    };

    const workers = Array.from({ length: Math.min(workerCount, Math.max(1, queue.length)) }, () => worker());
    await Promise.all(workers);
    await writeChain;

    if (firstError) throw firstError;
    if (signal?.aborted) throw makeAbortError();

    const finalSize = observedSize ?? loadedBytes;
    if (finalSize > 0) {
      const merged = mergeCoveredIntervals(coveredIntervals);
      if (merged.length !== 1 || merged[0]![0] !== 0 || merged[0]![1] !== finalSize) {
        throw new Error("中继分片完整性校验失败：存在缺失字节区间");
      }
    }

    const cachedName = await commitFile(finalSize);
    return {
      cachedName,
      size: finalSize,
      mime,
      mtime: observedMtime ?? 0,
      peakInFlight,
      retries,
    };
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
  }
}
