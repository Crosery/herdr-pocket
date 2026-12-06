export const MOBILE_PORTAL_FS_PREFIX = "/v1/portal-fs";

export const MOBILE_VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg)$/i;
const MOBILE_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)$/i;
const PREFIX_TAG_RE = /^(?:\[(?:Image|Video|File|Attachment|图片|视频|文件)\s*#?\d*\]\s*)+/i;

export interface MobileVideoAttachment {
  raw: string;
  path: string;
  name: string;
  ext: string;
}

export interface MobileClassifiedAttachments {
  videos: MobileVideoAttachment[];
  images: string[];
  others: string[];
}

const URL_SCHEME_RE = /^(?:https?:\/\/|blob:|data:|pocket-local:\/\/)/i;
const MOBILE_GLOB_OR_TEMPLATE_RE = /[*?{}<>]|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{)/;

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
    if (!MOBILE_VIDEO_EXT_RE.test(unwrapped) && !MOBILE_IMAGE_EXT_RE.test(unwrapped)) {
      const stripped = unwrapped.replace(/[?#].*$/, "");
      if (MOBILE_VIDEO_EXT_RE.test(stripped) || MOBILE_IMAGE_EXT_RE.test(stripped)) {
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

/** True when a file path or attachment line points to a supported video file. */
export function isMobileVideoPath(raw: string): boolean {
  const cleaned = cleanMobileAttachmentLine(raw);
  return Boolean(cleaned && MOBILE_VIDEO_EXT_RE.test(cleaned) && !MOBILE_GLOB_OR_TEMPLATE_RE.test(cleaned));
}

/** Extracts video metadata from an attachment line, or `null` if it is not a video path. */
export function extractMobileVideoAttachment(line: string): MobileVideoAttachment | null {
  const cleaned = cleanMobileAttachmentLine(line);
  if (!cleaned || !MOBILE_VIDEO_EXT_RE.test(cleaned) || MOBILE_GLOB_OR_TEMPLATE_RE.test(cleaned)) return null;
  const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
  const extMatch = /\.([a-z0-9]+)$/i.exec(name);
  return {
    raw: line,
    path: cleaned,
    name,
    ext: (extMatch?.[1] ?? "VIDEO").toUpperCase(),
  };
}

/** Classifies trailing chat attachment lines into video cards, image chips, and generic files. */
export function classifyMobileAttachmentLines(lines: readonly string[]): MobileClassifiedAttachments {
  const videos: MobileVideoAttachment[] = [];
  const images: string[] = [];
  const others: string[] = [];
  const seenVideoPaths = new Set<string>();

  for (const line of lines) {
    const vid = extractMobileVideoAttachment(line);
    if (vid) {
      if (!seenVideoPaths.has(vid.path)) {
        seenVideoPaths.add(vid.path);
        videos.push(vid);
      }
      continue;
    }
    const cleaned = cleanMobileAttachmentLine(line);
    if (
      (MOBILE_IMAGE_EXT_RE.test(cleaned) && !MOBILE_GLOB_OR_TEMPLATE_RE.test(cleaned)) ||
      /^\[(?:Image|image|图片)\s*#?\d*\]$/i.test(line.trim())
    ) {
      images.push(line);
    } else if (/^\[(?:Video|video|视频)\s*#?\d*\]$/i.test(line.trim())) {
      // Placeholder tags are suppressed when real video paths are present; caller checks `videos.length`.
      others.push(line);
    } else {
      others.push(line);
    }
  }

  return {
    videos,
    images,
    others: videos.length > 0 ? others.filter((l) => !/^\[(?:Video|video|视频)\s*#?\d*\]$/i.test(l.trim())) : others,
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

/** Builds a Range-streamable direct HTTP video URL from an active host endpoint and `portal.fileTicket`. */
export function buildMobileDirectStreamUrl(
  endpoint: { addr: string; port: number } | null | undefined,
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
