import { joinImageBoundaryText } from "./chatImageBoundary";

const INLINE_IMAGE_LIMIT = 24;
const INLINE_VIDEO_LIMIT = 12;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?)$/i;
const MAYBE_IMAGE_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?)(?:[^a-z0-9]|$)/i;
export const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp)$/i;
const MAYBE_VIDEO_RE = /\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp)(?:[^a-z0-9]|$)/i;

export function hasPotentialImageExt(text: string): boolean {
  return text.indexOf(".") !== -1 && MAYBE_IMAGE_RE.test(text);
}

export function hasPotentialVideoExt(text: string): boolean {
  return text.indexOf(".") !== -1 && MAYBE_VIDEO_RE.test(text);
}
const ESCAPED_VIDEO_PATH_RE =
  /(?:^|[\s"'`(<@])((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)(?:\\ |[^\s"'`<>|(){}[\]])+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp))(?=[?#\s"'`<>|(){}[\]),.;:]|$)/gi;
const MD_VIDEO_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp)(?:[?#][^)\s]*)?)\)/gi;
const PATH_VIDEO_RE =
  /(?:^|[\s"'`(<@，。！？；：、（）【】《》“”‘’])((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp))(?![a-zA-Z0-9_-])|(?:^|[\s"'`(<@，。！？；：、（）【】《》“”‘’])([a-zA-Z0-9._-]+\/[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp))(?![a-zA-Z0-9_-])|(?<=[\u4e00-\u9fff])((?:file:\/\/|\/(?:Users|home|tmp|var|opt|etc|private|Volumes|content|mnt|srv|data|app|workspace|root)\/|~\/|[a-zA-Z]:\\)[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp))(?![a-zA-Z0-9_-])/gi;
const QUOTED_VIDEO_RE =
  /["']((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)[^"'\r\n<>|;`]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp))["']/gi;
const STANDALONE_SPACED_VIDEO_PATH_RE =
  /^(?:file:\/\/)?(?:~\/|\/[^\s/]+\/|[A-Za-z]:\\)[^\r\n|;&<>`，。！？；：、]+\.(?:mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg|flv|wmv|3gp)$/i;
const VIDEO_PREFIX_TAG_RE = /^(?:\[(?:Video|视频|File|Attachment)\s*#?\d*\]\s*)+/i;
const ESCAPED_PATH_RE =
  /(?:^|[\s"'`(<@])((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)(?:\\ |[^\s"'`<>|(){}[\]])+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?))(?=[?#\s"'`<>|(){}[\]),.;:]|$)/gi;
const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;
const PATH_IMAGE_RE =
  /(?:^|[\s"'`(<@，。！？；：、（）【】《》“”‘’])((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?))(?![a-zA-Z0-9_-])|(?:^|[\s"'`(<@，。！？；：、（）【】《》“”‘’])([a-zA-Z0-9._-]+\/[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?))(?![a-zA-Z0-9_-])|(?<=[\u4e00-\u9fff])((?:file:\/\/|\/(?:Users|home|tmp|var|opt|etc|private|Volumes|content|mnt|srv|data|app|workspace|root)\/|~\/|[a-zA-Z]:\\)[^\s"'`<>|(){}[\]，。！？；：、（）【】《》“”‘’]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?))(?![a-zA-Z0-9_-])/gi;
const QUOTED_IMAGE_RE =
  /["']((?:file:\/\/)?(?:~\/|\/(?!\/)|\.\.?\/|[a-zA-Z]:\\)[^"'\r\n<>|;`]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?))["']/gi;
const STANDALONE_SPACED_PATH_RE =
  /^(?:file:\/\/)?(?:~\/|\/[^\s/]+\/|[A-Za-z]:\\)[^\r\n|;&<>`，。！？；：、]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|heif|tiff?)$/i;
const IMAGE_PREFIX_TAG_RE = /^(?:\[(?:Image|图片|File|Attachment)\s*#?\d*(?:,\s*\d+\s*[x×]\s*\d+)?\]\s*)+/i;
export const ATTACHMENT_PLACEHOLDER_RE = /\[(图片|视频|文件) #(\d+)\]/g;
const HAS_ATTACHMENT_PLACEHOLDER_RE = /\[(图片|视频|文件) #(\d+)\]/;

export type AttachmentTokenKind = "image" | "video" | "file";

function tokenKindOf(label: string | undefined): AttachmentTokenKind {
  return label === "图片" ? "image" : label === "视频" ? "video" : "file";
}

export interface ComposerAttachmentTokenPart {
  kind: "text" | "token";
  text: string;
  attKind?: AttachmentTokenKind;
}

/** Splits composer draft text into plain text runs and `[图片 #n]` / `[视频 #n]` / `[文件 #n]` badge tokens. */
export function splitComposerAttachmentTokens(
  text: string,
  allowedTokens?: ReadonlySet<string>,
): ComposerAttachmentTokenPart[] {
  if (!text || !HAS_ATTACHMENT_PLACEHOLDER_RE.test(text)) {
    return text ? [{ kind: "text", text }] : [];
  }
  const out: ComposerAttachmentTokenPart[] = [];
  let cursor = 0;
  for (const m of text.matchAll(ATTACHMENT_PLACEHOLDER_RE)) {
    if (allowedTokens && !allowedTokens.has(m[0])) continue;
    const start = m.index ?? 0;
    if (start > cursor) {
      out.push({ kind: "text", text: text.slice(cursor, start) });
    }
    out.push({
      kind: "token",
      text: m[0],
      attKind: tokenKindOf(m[1]),
    });
    cursor = start + m[0].length;
  }
  if (cursor < text.length) {
    out.push({ kind: "text", text: text.slice(cursor) });
  }
  return out;
}

export interface AttachmentTokenGlyphs {
  open: string;
  label: string;
  gap: string;
  hash: string;
  num: string;
  close: string;
}

/**
 * Splits a `[图片 #n]` / `[文件 #n]` token into glyph runs for the composer's mirror pill.
 *
 * The runs always concatenate back to the exact token: the mirror layer behind the textarea must
 * contain the same characters in the same font, or the caret drifts. Styling may only recolor runs
 * (the brackets are drawn transparent and act as the pill's side padding), never resize them.
 */
export function attachmentTokenGlyphs(token: string): AttachmentTokenGlyphs | null {
  const m = /^(\[)(图片|视频|文件)( )(#)(\d+)(\])$/.exec(token);
  if (!m) return null;
  const [, open = "[", label = "", gap = " ", hash = "#", num = "", close = "]"] = m;
  return { open, label, gap, hash, num, close };
}

/**
 * Finds an attachment placeholder token immediately adjacent to `caret` (`backward` for Backspace,
 * `forward` for Delete) so the composer can delete the entire token and its staged attachment atomically.
 */
export function findAdjacentAttachmentToken(
  text: string,
  caret: number,
  direction: "backward" | "forward",
  allowedTokens?: ReadonlySet<string>,
): { token: string; start: number; end: number } | null {
  if (!text || !HAS_ATTACHMENT_PLACEHOLDER_RE.test(text)) return null;
  for (const m of text.matchAll(ATTACHMENT_PLACEHOLDER_RE)) {
    const token = m[0];
    if (allowedTokens && !allowedTokens.has(token)) continue;
    const start = m.index ?? 0;
    const end = start + token.length;
    if (direction === "backward" && caret > start && caret <= end) {
      return { token, start, end };
    }
    if (direction === "forward" && caret >= start && caret < end) {
      return { token, start, end };
    }
  }
  return null;
}

export interface StagedAttachmentToken {
  token: string;
  start: number;
  end: number;
}

/**
 * Lists every `[图片 #n]` / `[文件 #n]` placeholder in `text` that belongs to a currently staged
 * attachment (`allowedTokens`). A literal `[图片 #99]` the user typed by hand stays plain text.
 */
export function findStagedAttachmentTokens(
  text: string,
  allowedTokens?: ReadonlySet<string>,
): StagedAttachmentToken[] {
  if (!text || !HAS_ATTACHMENT_PLACEHOLDER_RE.test(text)) return [];
  if (allowedTokens && allowedTokens.size === 0) return [];
  const out: StagedAttachmentToken[] = [];
  for (const m of text.matchAll(ATTACHMENT_PLACEHOLDER_RE)) {
    const token = m[0];
    if (allowedTokens && !allowedTokens.has(token)) continue;
    const start = m.index ?? 0;
    out.push({ token, start, end: start + token.length });
  }
  return out;
}

export type CaretSelectionDirection = "forward" | "backward" | "none";

export interface ComposerSelectionStep {
  start: number;
  end: number;
  direction: CaretSelectionDirection;
}

function tokenEndingAtOrContaining(tokens: readonly StagedAttachmentToken[], pos: number) {
  return tokens.find((t) => pos > t.start && pos <= t.end) ?? null;
}

function tokenStartingAtOrContaining(tokens: readonly StagedAttachmentToken[], pos: number) {
  return tokens.find((t) => pos >= t.start && pos < t.end) ?? null;
}

function tokenStrictlyContaining(tokens: readonly StagedAttachmentToken[], pos: number) {
  return tokens.find((t) => pos > t.start && pos < t.end) ?? null;
}

/**
 * Computes the caret/selection after an ArrowLeft / ArrowRight keypress so staged attachment
 * pills behave like a single glyph. Returns `null` when the browser's default step is already
 * correct (the caller must then NOT preventDefault).
 *
 * - Collapsed: `←` from `t.end` or inside the token lands on `t.start`; `→` from `t.start` or
 *   inside lands on `t.end`.
 * - Range without Shift: collapses to the edge in the arrow's direction, snapped out of a token.
 * - Shift: moves the active edge (`selDir` `"backward"` = start, otherwise end) across whole tokens.
 */
export function computeArrowStepAcrossTokens(
  text: string,
  tokens: readonly StagedAttachmentToken[],
  selStart: number,
  selEnd: number,
  direction: "left" | "right",
  shiftKey: boolean,
  selDir: CaretSelectionDirection = "none",
): ComposerSelectionStep | null {
  if (!tokens.length) return null;
  const len = text.length;
  const lo = Math.max(0, Math.min(selStart, selEnd, len));
  const hi = Math.max(0, Math.min(Math.max(selStart, selEnd), len));
  const left = direction === "left";

  if (!shiftKey) {
    if (lo === hi) {
      const t = left ? tokenEndingAtOrContaining(tokens, lo) : tokenStartingAtOrContaining(tokens, lo);
      if (!t) return null;
      const pos = left ? t.start : t.end;
      return { start: pos, end: pos, direction: "none" };
    }
    // A range collapses to its edge in the arrow's direction; only intervene when that edge
    // sits inside a token.
    const edge = left ? lo : hi;
    const inside = tokenStrictlyContaining(tokens, edge);
    if (!inside) return null;
    const pos = left ? inside.start : inside.end;
    return { start: pos, end: pos, direction: "none" };
  }

  // Shift+Arrow: the anchor stays put, the focus edge moves.
  const collapsed = lo === hi;
  const focusIsStart = collapsed ? left : selDir === "backward";
  const anchor = focusIsStart ? hi : lo;
  const focus = focusIsStart ? lo : hi;
  let next: number;
  if (left) {
    const t = tokenEndingAtOrContaining(tokens, focus);
    if (!t) return null;
    next = t.start;
  } else {
    const t = tokenStartingAtOrContaining(tokens, focus);
    if (!t) return null;
    next = t.end;
  }
  if (next === focus) return null;
  if (next === anchor) return { start: anchor, end: anchor, direction: "none" };
  if (next < anchor) return { start: next, end: anchor, direction: "backward" };
  return { start: anchor, end: next, direction: "forward" };
}

/**
 * Keeps a collapsed caret out of staged `[图片 #n]` / `[文件 #n]` pills. Range selections are never
 * disturbed.
 *
 * - `"nav"` (keyboard / non-pointer `select`): honors movement direction so moving right from
 *   `prevCaret <= t.start` (e.g. `Option+Right`, `Ctrl+F`, or an unhandled `ArrowRight`) ALWAYS
 *   advances to `t.end` instead of bouncing back to `t.start` and trapping the caret on the left;
 *   moving left from `prevCaret >= t.end` always advances to `t.start`.
 * - `"click"` (mouse / tap): snaps to the nearer boundary; an exact tie goes toward `prevCaret`'s
 *   side, else `t.end`.
 */
export function snapCollapsedCaretOutsideTokens(
  tokens: readonly StagedAttachmentToken[],
  selStart: number,
  selEnd: number,
  prevCaret?: number | null,
  mode: "click" | "nav" = "click",
): number | null {
  if (selStart !== selEnd) return null;
  const t = tokenStrictlyContaining(tokens, selStart);
  if (!t) return null;
  if (mode === "nav" && typeof prevCaret === "number") {
    if (prevCaret <= t.start) return t.end;
    if (prevCaret >= t.end) return t.start;
  }
  const toStart = selStart - t.start;
  const toEnd = t.end - selStart;
  if (toStart < toEnd) return t.start;
  if (toEnd < toStart) return t.end;
  if (typeof prevCaret === "number" && prevCaret <= t.start) return t.start;
  return t.end;
}

export interface MessageTextSegment {
  kind: "text";
  text: string;
}

export interface MessageImagesSegment {
  kind: "images";
  targets: string[];
  /** True when these targets replaced standalone image-path line(s) rather than trailing a prose line. */
  replacedLine?: boolean;
}

export type MessageImageSegment = MessageTextSegment | MessageImagesSegment;

export interface ParsedMessageImageSegments {
  segments: MessageImageSegment[];
  targets: string[];
  hasInlineImages: boolean;
}

export interface AttachmentPlacementEntry {
  placeholder?: string;
  path: string;
}

export interface OutgoingAttachmentLike {
  id: string;
  name: string;
  kind: string;
  size?: number;
  previewUrl?: string;
  placeholder?: string;
  hostRef?: string;
}

export type OutgoingVisualItem =
  | { kind: "preview"; id: string; url: string; name: string }
  | { kind: "path"; target: string };

export type OutgoingVideoItem =
  | { kind: "preview"; id: string; url: string; name: string; target?: string; size?: number }
  | { kind: "path"; target: string; name?: string; size?: number };

export type OutgoingDisplaySegment =
  | { kind: "text"; text: string }
  | { kind: "images"; items: OutgoingVisualItem[]; replacedLine?: boolean }
  | { kind: "videos"; items: OutgoingVideoItem[]; replacedLine?: boolean };

export interface ParsedOutgoingDisplay {
  segments: OutgoingDisplaySegment[];
  hasInlineImages: boolean;
  hasInlineVideos?: boolean;
  consumedAttachmentIds: Set<string>;
  consumedPaths: Set<string>;
}

export interface MessageVideosSegment {
  kind: "videos";
  targets: string[];
  replacedLine?: boolean;
}

export type MessageVideoSegment = MessageTextSegment | MessageVideosSegment;

export interface ParsedMessageVideoSegments {
  segments: MessageVideoSegment[];
  targets: string[];
  hasInlineVideos: boolean;
}

/** A path segment elided by an agent (`.../x.png`, `a/.../b.png`, `wxacode/...png`, `…/x.png`). */
const ELLIPSIS_SEGMENT_RE = /(?:^|[\\/])(?:\.{3,}|…)/;
/** Ellipsis anywhere inside a path or filename (`a...b.png`, `shot….jpg`). */
const ELLIPSIS_ANYWHERE_RE = /\.{3,}|…/;
/** Numeric or single-letter range pseudo-paths (`profile/default-avatar/01..08.jpg`, `img_1..5.png`, `1..10.mp4`, `frame01..frame08.jpg`, `a..z.png`), while preserving `../up/c.png`. */
const RANGE_PSEUDO_PATH_RE =
  /(?:\d+\.\.(?:[A-Za-z_-]*\d+)|(?:^|[^A-Za-z0-9])[A-Za-z]\.\.[A-Za-z](?=[^A-Za-z0-9]|$))/;
/** Paths that live on an Android device / emulator, never on the host computer. */
const DEVICE_PATH_RE = /^\/(?:data\/local\/tmp|data\/data|data\/user|sdcard|storage\/emulated|storage\/self|mnt\/sdcard)(?:\/|$)/i;
/** HTTP API routes quoted in prose (`/v1/public/...png`, `/api/x.png`): not files on disk. */
const API_ROUTE_RE = /^\/(?:v\d+|api)\//i;
/** Shell globs or template placeholders (`/tutorials/*.MP4`, `dist/**\/*.mp4`, `a_?.png`, `assets/{a,b}.png`, `$DIR/out.mp4`). */
const GLOB_OR_TEMPLATE_PATH_RE = /[*?{}<>]|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{)/;

/**
 * Normalizes a local file path or `file://` URI into a plain OS filesystem path.
 * - Strips case-insensitive `file://` (and optional `localhost/` authority).
 * - Decodes percent-encoded UTF-8 sequences (e.g. CJK `%E5%BC%B9%E5%94%B1` and `%20`) ONLY when
 *   the input carried a `file://` URI scheme, leaving literal `%` and `+` in raw OS paths intact.
 * - Normalizes Windows `file:///C:/...` -> `C:/...`.
 */
export function normalizeFileUriPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  let body = trimmed.slice("file://".length);
  if (/^localhost\//i.test(body)) {
    body = body.slice("localhost".length);
  }
  try {
    body = decodeURIComponent(body);
  } catch {
    // Keep raw path when percent-encoding is malformed (e.g. `100%ZZ.mp4`).
  }
  if (/^\/[A-Za-z]:(?:\/|\\|$)/.test(body)) {
    body = body.slice(1);
  }
  return body.trim();
}

/** Whether a cleaned target could plausibly be a local video file on the agent's computer. */
export function isRenderableVideoTarget(target: string): boolean {
  const t = /^file:\/\//i.test(target) ? normalizeFileUriPath(target) : target;
  if (!VIDEO_EXT_RE.test(t)) return false;
  if (ELLIPSIS_SEGMENT_RE.test(t)) return false;
  if (ELLIPSIS_ANYWHERE_RE.test(t)) return false;
  if (RANGE_PSEUDO_PATH_RE.test(t)) return false;
  if (DEVICE_PATH_RE.test(t)) return false;
  if (API_ROUTE_RE.test(t)) return false;
  if (GLOB_OR_TEMPLATE_PATH_RE.test(t)) return false;
  return true;
}

const URL_SCHEME_RE = /^(?:https?:\/\/|blob:|data:|pocket-local:\/\/)/i;
const MEDIA_EXT_ANY_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|heif|mp4|mov|webm|m4v|mkv|avi|ogv|mpg|mpeg)$/i;

function stripUrlQueryOrHash(raw: string): string {
  if (URL_SCHEME_RE.test(raw)) return raw.replace(/[?#].*$/, "");
  if (/^file:\/\//i.test(raw)) {
    // Preserve `#` in legal macOS/Linux filenames like `file:///.../Screen Recording #1.mp4`,
    // while still stripping trailing `?query#fragment` on `file:///.../demo.mp4?t=12#chapter1`.
    if (MEDIA_EXT_ANY_RE.test(raw)) return raw;
    const stripped = raw.replace(/[?#].*$/, "");
    return MEDIA_EXT_ANY_RE.test(stripped) ? stripped : raw;
  }
  return raw;
}

function cleanVideoTarget(raw: string): string | null {
  const unescaped = raw.trim().replace(/\\ /g, " ");
  const trimmed = unescaped.replace(/^["'`<(@]+|["'`>),.;:]+$/g, "");
  const cleaned = stripUrlQueryOrHash(trimmed);
  if (!cleaned || /^https?:\/\//i.test(cleaned) || cleaned.startsWith("//")) return null;
  if (!isRenderableVideoTarget(cleaned)) return null;
  return cleaned;
}

function extractOrderedVideoMatchesFromLine(line: string): Array<{ index: number; end: number; target: string }> {
  const hits: Array<{ index: number; end: number; target: string }> = [];

  for (const m of line.matchAll(MD_VIDEO_LINK_RE)) {
    const target = m[1] ? cleanVideoTarget(m[1]) : null;
    if (target && m.index !== undefined) {
      hits.push({ index: m.index, end: m.index + m[0].length, target });
    }
  }

  for (const m of line.matchAll(QUOTED_VIDEO_RE)) {
    const raw = m[1];
    const target = raw ? cleanVideoTarget(raw) : null;
    if (target && m.index !== undefined) {
      hits.push({ index: m.index, end: m.index + m[0].length, target });
    }
  }

  for (const m of line.matchAll(ESCAPED_VIDEO_PATH_RE)) {
    const raw = m[1];
    if (!raw || !raw.includes("\\ ")) continue;
    const target = cleanVideoTarget(unescapeShellSpaces(raw));
    if (target && m.index !== undefined) {
      const start = m.index + m[0].indexOf(raw);
      hits.push({ index: start, end: start + raw.length, target });
    }
  }

  for (const m of line.matchAll(PATH_VIDEO_RE)) {
    const raw = m[1] || m[2] || m[3];
    const target = raw ? cleanVideoTarget(raw) : null;
    if (raw && target && m.index !== undefined) {
      const start = m.index + m[0].indexOf(raw);
      hits.push({ index: start, end: start + raw.length, target });
    }
  }

  hits.sort((a, b) => a.index - b.index || b.end - a.end);
  const nonOverlapping: Array<{ index: number; end: number; target: string }> = [];
  let cursor = -1;
  for (const h of hits) {
    if (h.index < cursor) continue;
    nonOverlapping.push(h);
    cursor = h.end;
  }
  return nonOverlapping;
}

function inspectLineVideos(line: string): { targets: string[]; standalone: boolean } {
  const trimmed = line.trim();
  if (!trimmed || !hasPotentialVideoExt(trimmed)) return { targets: [], standalone: false };

  const withoutPrefix = trimmed.replace(VIDEO_PREFIX_TAG_RE, "").trim();
  const unwrapped = withoutPrefix
    .replace(/^@/, "")
    .replace(/^["'`<]+|["'`>]+$/g, "")
    .trim();

  if (
    STANDALONE_SPACED_VIDEO_PATH_RE.test(unwrapped) &&
    !/^https?:\/\//i.test(unwrapped) &&
    !unwrapped.startsWith("//")
  ) {
    const target = cleanVideoTarget(unescapeShellSpaces(unwrapped));
    if (target) {
      const multiHits = extractOrderedVideoMatchesFromLine(withoutPrefix);
      if (multiHits.length > 1) {
        const residual = stripMatchedSpans(withoutPrefix, multiHits);
        if (!residual) {
          return { targets: multiHits.map((h) => h.target), standalone: true };
        }
      }
      return { targets: [target], standalone: true };
    }
  }

  const hits = extractOrderedVideoMatchesFromLine(line);
  if (hits.length === 0) return { targets: [], standalone: false };
  const residual = stripMatchedSpans(withoutPrefix, extractOrderedVideoMatchesFromLine(withoutPrefix));
  return {
    targets: hits.map((h) => h.target),
    standalone: residual.length === 0,
  };
}

/** Extracts local video file paths referenced in message lines or attachment arrays in document order. */
export function extractVideoTargets(inputs: string | readonly string[], limit = INLINE_VIDEO_LIMIT): string[] {
  const list = typeof inputs === "string" ? [inputs] : inputs;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || !hasPotentialVideoExt(raw)) continue;
    let inFence = false;
    for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const { targets } = inspectLineVideos(line);
      for (const t of targets) {
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** Splits a message into ordered text and inline video card segments while respecting fenced code blocks. */
export function parseMessageVideoSegments(
  rawText: string,
  opts?: { respectCodeFences?: boolean; splitInlinePaths?: boolean; limit?: number },
): ParsedMessageVideoSegments {
  if (!rawText) return { segments: [], targets: [], hasInlineVideos: false };
  if (!hasPotentialVideoExt(rawText)) {
    const trimmed = trimBlankBoundaryLinesFast(rawText);
    return {
      segments: trimmed ? [{ kind: "text", text: trimmed }] : [],
      targets: [],
      hasInlineVideos: false,
    };
  }
  const respectFences = opts?.respectCodeFences ?? true;
  const splitInlinePaths = opts?.splitInlinePaths ?? false;
  const limit = opts?.limit ?? INLINE_VIDEO_LIMIT;
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  const segments: MessageVideoSegment[] = [];
  const allTargets: string[] = [];
  const seenAll = new Set<string>();
  let textBuf: string[] = [];
  let inFence = false;

  const flushText = () => {
    if (!textBuf.length) return;
    let start = 0;
    let end = textBuf.length;
    while (start < end && !textBuf[start]!.trim()) start += 1;
    while (end > start && !textBuf[end - 1]!.trim()) end -= 1;
    if (start < end) {
      const joined = textBuf.slice(start, end).join("\n");
      const prev = segments[segments.length - 1];
      if (prev?.kind === "text") prev.text = `${prev.text}\n${joined}`;
      else segments.push({ kind: "text", text: joined });
    }
    textBuf = [];
  };

  const pushVideos = (targets: string[], replacedLine: boolean) => {
    const fresh: string[] = [];
    for (const t of targets) {
      if (seenAll.has(t) || allTargets.length >= limit) continue;
      seenAll.add(t);
      allTargets.push(t);
      fresh.push(t);
    }
    if (!fresh.length) return;
    const prev = segments[segments.length - 1];
    if (prev?.kind === "videos" && Boolean(prev.replacedLine) === replacedLine) {
      prev.targets.push(...fresh);
    } else {
      segments.push({ kind: "videos", targets: fresh, replacedLine });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (respectFences && /^```/.test(trimmed)) {
      inFence = !inFence;
      textBuf.push(line);
      continue;
    }
    if (inFence) {
      textBuf.push(line);
      continue;
    }
    const { targets, standalone } = inspectLineVideos(line);
    if (!targets.length) {
      textBuf.push(line);
      continue;
    }
    if (standalone) {
      const hasRoom = targets.some((t) => !seenAll.has(t)) && allTargets.length < limit;
      if (hasRoom) {
        flushText();
        pushVideos(targets, true);
      } else {
        textBuf.push(line);
      }
    } else if (splitInlinePaths) {
      const hits = extractOrderedVideoMatchesFromLine(line);
      if (hits.length > 0) {
        let cursor = 0;
        for (const h of hits) {
          let spanStart = h.index;
          let spanEnd = h.end;
          const openCh = spanStart > cursor ? line[spanStart - 1] : "";
          const closeCh = spanEnd < line.length ? line[spanEnd] : "";
          if (
            (openCh === "`" && closeCh === "`") ||
            (openCh === '"' && closeCh === '"') ||
            (openCh === "'" && closeCh === "'") ||
            (openCh === "<" && closeCh === ">")
          ) {
            spanStart -= 1;
            spanEnd += 1;
          }
          const prefix = line.slice(cursor, spanStart).trim();
          if (prefix) textBuf.push(prefix);
          const hasRoom = !seenAll.has(h.target) && allTargets.length < limit;
          if (hasRoom) {
            flushText();
            pushVideos([h.target], true);
          } else {
            textBuf.push(line.slice(spanStart, spanEnd));
          }
          cursor = spanEnd;
        }
        const tail = line.slice(cursor).trim();
        if (tail) textBuf.push(tail);
      } else {
        textBuf.push(line);
        flushText();
        pushVideos(targets, false);
      }
    } else {
      textBuf.push(line);
      flushText();
      pushVideos(targets, false);
    }
  }

  flushText();
  return {
    segments,
    targets: allTargets,
    hasInlineVideos: allTargets.length > 0,
  };
}

/** Whether a cleaned target could plausibly be an image file on the agent's computer. */
export function isRenderableImageTarget(target: string): boolean {
  const t = /^file:\/\//i.test(target) ? normalizeFileUriPath(target) : target;
  if (ELLIPSIS_SEGMENT_RE.test(t)) return false;
  if (ELLIPSIS_ANYWHERE_RE.test(t)) return false;
  if (RANGE_PSEUDO_PATH_RE.test(t)) return false;
  if (DEVICE_PATH_RE.test(t)) return false;
  if (API_ROUTE_RE.test(t)) return false;
  if (GLOB_OR_TEMPLATE_PATH_RE.test(t)) return false;
  return true;
}

function cleanImageTarget(raw: string): string | null {
  const unescaped = raw.trim().replace(/\\ /g, " ");
  const trimmed = unescaped.replace(/^["'`<(@]+|["'`>),.;:]+$/g, "");
  const cleaned = stripUrlQueryOrHash(trimmed);
  if (!cleaned || /^https?:\/\//i.test(cleaned) || cleaned.startsWith("//")) return null;
  if (!IMAGE_EXT_RE.test(cleaned)) return null;
  if (!isRenderableImageTarget(cleaned)) return null;
  return cleaned;
}

// Known-missing chat images ------------------------------------------------------------------------
//
// Agents often mention screenshots that never existed on this computer (relative to another repo,
// already deleted, or on a phone). Without memory, every re-render / tab switch re-requested them and
// logged another `failed to load <img>`. Remember misses per (cwd, target) for the app session.

const MISSING_LIMIT = 512;
const missingImages = new Map<string, number>();

export function chatImageKey(target: string, cwd?: string | null): string {
  return `${cwd?.trim() || ""}\u0000${target}`;
}

export function markChatImageMissing(target: string, cwd?: string | null, now = Date.now()): void {
  const key = chatImageKey(target, cwd);
  missingImages.delete(key);
  missingImages.set(key, now);
  while (missingImages.size > MISSING_LIMIT) {
    const oldest = missingImages.keys().next().value;
    if (oldest === undefined) break;
    missingImages.delete(oldest);
  }
}

export function isChatImageKnownMissing(target: string, cwd?: string | null): boolean {
  return missingImages.has(chatImageKey(target, cwd));
}

export function clearChatImageMissingCache(): void {
  missingImages.clear();
}

/** Marks `<img>` elements whose failure is an expected fallback (chat-referenced paths), not a broken asset. */
export const OPTIONAL_IMAGE_ATTR = "data-pocket-optional";

/**
 * Log level for a failed `<img>`/`<script>`/... load. Genuine app UI assets stay `error`; chat-referenced
 * images (they render a path fallback) are expected and only `debug`; a `blob:` URL that no longer loads
 * means it was revoked while still on screen, which is a lifecycle bug worth seeing but not a crash: `warn`.
 */
export function resourceErrorLevel(src: string, optional: boolean): "error" | "warn" | "debug" {
  if (optional) return "debug";
  if (/^blob:/i.test(src)) return "warn";
  return "error";
}

function unescapeShellSpaces(raw: string): string {
  return raw.replace(/\\([ ()[\]'"])/g, "$1");
}

/** Whether a cleaned target is an explicit absolute, tilde, or file-URI local path rather than a bare cwd-relative path. */
export function isAbsoluteImageTarget(target: string): boolean {
  return /^(?:file:\/\/|\/(?!\/)|~\/|[A-Za-z]:[\\/])/i.test(target);
}

/**
 * Masks Markdown fenced code blocks (supporting CommonMark blockquote prefixes `>` and variable-length
 * nested backtick/tilde fences) and CommonMark inline code spans (including multi-line spans within a
 * paragraph, plus unclosed streaming spans when `maskUnclosedInlineCode` is true).
 *
 * Preserves `\n` characters verbatim so line indices match `rawText.split("\n")` 1:1 while keeping every
 * masked code character replaced with `" "`.
 */
function maskMarkdownCode(
  normalizedText: string,
  opts: {
    respectCodeFences: boolean;
    ignoreInlineCode: boolean;
    maskUnclosedInlineCode: boolean;
  },
): string {
  const { respectCodeFences, ignoreInlineCode, maskUnclosedInlineCode } = opts;
  if (!respectCodeFences && !ignoreInlineCode) return normalizedText;

  const lines = normalizedText.split("\n");
  const maskedLines = new Array<string>(lines.length);
  const blankLine = new Array<boolean>(lines.length);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceQuoteDepth = 0;

  const countQuoteDepth = (prefix: string): number => {
    let n = 0;
    for (let i = 0; i < prefix.length; i += 1) {
      if (prefix[i] === ">") n += 1;
    }
    return n;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!respectCodeFences) {
      maskedLines[i] = line;
      blankLine[i] = /^\s*(?:>\s*)*$/.test(line);
      continue;
    }

    const qMatch = /^((?:\s*>)*)\s*(.*)$/.exec(line);
    const quotePrefix = qMatch?.[1] ?? "";
    const quoteDepth = countQuoteDepth(quotePrefix);
    const rest = qMatch?.[2] ?? line;

    if (inFence) {
      if (quoteDepth < fenceQuoteDepth) {
        // Leaving the enclosing blockquote terminates the fenced code block per CommonMark.
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceQuoteDepth = 0;
      } else {
        const closeRe = fenceChar === "`" ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/;
        const closeMatch = quoteDepth === fenceQuoteDepth ? closeRe.exec(rest) : null;
        maskedLines[i] = " ".repeat(line.length);
        blankLine[i] = true;
        if (closeMatch && closeMatch[1]!.length >= fenceLen) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          fenceQuoteDepth = 0;
        }
        continue;
      }
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(rest);
    if (openMatch) {
      const ch = openMatch[1]![0]!;
      const info = openMatch[2] ?? "";
      // CommonMark §4.5: backtick fence info strings cannot contain backticks (that's an inline code span).
      if (ch === "~" || !info.includes("`")) {
        inFence = true;
        fenceChar = ch;
        fenceLen = openMatch[1]!.length;
        fenceQuoteDepth = quoteDepth;
        maskedLines[i] = " ".repeat(line.length);
        blankLine[i] = true;
        continue;
      }
    }

    maskedLines[i] = line;
    blankLine[i] = /^\s*(?:>\s*)*$/.test(line);
  }

  if (!ignoreInlineCode) {
    return maskedLines.join("\n");
  }

  // Mask CommonMark inline backtick code spans across lines within each paragraph (bounded by blank lines).
  const maskParagraphInlineCode = (para: string, maskTailUnclosed: boolean): string => {
    if (!para.includes("`")) return para;
    let out = "";
    let i = 0;
    const len = para.length;
    while (i < len) {
      if (para[i] !== "`") {
        out += para[i]!;
        i += 1;
        continue;
      }
      // CommonMark §2.4: an odd run of preceding backslashes escapes a literal backtick outside code spans.
      let bsCount = 0;
      for (let b = i - 1; b >= 0 && para[b] === "\\"; b -= 1) bsCount += 1;
      if (bsCount % 2 === 1) {
        out += "`";
        i += 1;
        continue;
      }
      let tickEnd = i;
      while (tickEnd < len && para[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      let search = tickEnd;
      let closeStart = -1;
      while (search < len) {
        const next = para.indexOf("`", search);
        if (next < 0) break;
        let runEnd = next;
        while (runEnd < len && para[runEnd] === "`") runEnd += 1;
        if (runEnd - next === tickCount) {
          closeStart = next;
          break;
        }
        search = runEnd;
      }
      if (closeStart >= 0) {
        const spanEnd = closeStart + tickCount;
        for (let k = i; k < spanEnd; k += 1) {
          out += para[k] === "\n" ? "\n" : " ";
        }
        i = spanEnd;
      } else if (maskTailUnclosed) {
        // Active streaming partial: treat an unclosed backtick span at the tail paragraph as still-open code.
        for (let k = i; k < len; k += 1) {
          out += para[k] === "\n" ? "\n" : " ";
        }
        i = len;
      } else {
        out += para.slice(i, tickEnd);
        i = tickEnd;
      }
    }
    return out;
  };

  // A single trailing `\n` (optionally followed by unfinished whitespace/indentation on the final line
  // before a second newline arrives) is not a completed blank-line paragraph break; keep the tail paragraph live while streaming.
  const trailingContentEnd =
    maskedLines.length > 1 &&
    blankLine[maskedLines.length - 1] &&
    !blankLine[maskedLines.length - 2]
      ? maskedLines.length - 1
      : maskedLines.length;

  const outLines = new Array<string>(maskedLines.length);
  let pStart = 0;
  while (pStart < maskedLines.length) {
    if (blankLine[pStart]) {
      outLines[pStart] = maskedLines[pStart]!;
      pStart += 1;
      continue;
    }
    let pEnd = pStart;
    while (pEnd < maskedLines.length && !blankLine[pEnd]) pEnd += 1;
    const chunk = maskedLines.slice(pStart, pEnd).join("\n");
    const maskedChunk = maskParagraphInlineCode(
      chunk,
      maskUnclosedInlineCode && pEnd >= trailingContentEnd,
    ).split("\n");
    for (let k = 0; k < maskedChunk.length; k += 1) {
      outLines[pStart + k] = maskedChunk[k]!;
    }
    pStart = pEnd;
  }

  return outLines.join("\n");
}

interface LineImageMatchOptions {
  ignoreInlineCode?: boolean;
  relativeMarkdownOnly?: boolean;
  preMaskedLine?: string;
}

function extractOrderedMatchesFromLine(
  line: string,
  opts: LineImageMatchOptions = {},
): Array<{ index: number; end: number; target: string }> {
  const scanLine =
    opts.preMaskedLine !== undefined
      ? opts.preMaskedLine
      : opts.ignoreInlineCode
        ? maskMarkdownCode(line, {
            respectCodeFences: false,
            ignoreInlineCode: true,
            maskUnclosedInlineCode: false,
          })
        : line;
  const relativeMarkdownOnly = Boolean(opts.relativeMarkdownOnly);
  const hits: Array<{ index: number; end: number; target: string }> = [];

  for (const m of scanLine.matchAll(MD_IMAGE_RE)) {
    const target = m[1] ? cleanImageTarget(m[1]) : null;
    if (target && m.index !== undefined) {
      hits.push({ index: m.index, end: m.index + m[0].length, target });
    }
  }

  for (const m of scanLine.matchAll(QUOTED_IMAGE_RE)) {
    const raw = m[1];
    const target = raw ? cleanImageTarget(raw) : null;
    if (target && m.index !== undefined && (!relativeMarkdownOnly || isAbsoluteImageTarget(target))) {
      hits.push({ index: m.index, end: m.index + m[0].length, target });
    }
  }

  // Handle shell-escaped paths with spaces (e.g. `/Users/me/Screen\ Shot.png`)
  for (const m of scanLine.matchAll(ESCAPED_PATH_RE)) {
    const raw = m[1];
    if (!raw || !raw.includes("\\ ")) continue;
    const target = cleanImageTarget(unescapeShellSpaces(raw));
    if (target && m.index !== undefined && (!relativeMarkdownOnly || isAbsoluteImageTarget(target))) {
      const start = m.index + m[0].indexOf(raw);
      hits.push({ index: start, end: start + raw.length, target });
    }
  }

  for (const m of scanLine.matchAll(PATH_IMAGE_RE)) {
    const raw = m[1] || m[2] || m[3];
    const target = raw ? cleanImageTarget(raw) : null;
    if (raw && target && m.index !== undefined && (!relativeMarkdownOnly || isAbsoluteImageTarget(target))) {
      const start = m.index + m[0].indexOf(raw);
      hits.push({ index: start, end: start + raw.length, target });
    }
  }

  hits.sort((a, b) => a.index - b.index || b.end - a.end);

  // Drop overlapping matches (keep earlier / wider span, e.g. markdown or quoted over inner bare path)
  const nonOverlapping: Array<{ index: number; end: number; target: string }> = [];
  let cursor = -1;
  for (const h of hits) {
    if (h.index < cursor) continue;
    nonOverlapping.push(h);
    cursor = h.end;
  }
  return nonOverlapping;
}

/**
 * Inspects a single line and determines whether it is a standalone image line
 * (containing only image path(s) / markdown image(s) / optional `[Image #n]` prefix)
 * or a prose line that references image path(s) inline.
 */
function inspectLineImages(
  line: string,
  opts: LineImageMatchOptions = {},
): { targets: string[]; standalone: boolean } {
  const rawTrimmed = line.trim();
  if (!rawTrimmed) return { targets: [], standalone: false };
  const effectiveLine =
    opts.preMaskedLine !== undefined
      ? opts.preMaskedLine
      : opts.ignoreInlineCode
        ? maskMarkdownCode(line, {
            respectCodeFences: false,
            ignoreInlineCode: true,
            maskUnclosedInlineCode: false,
          })
        : line;
  if (!effectiveLine.trim()) return { targets: [], standalone: false };

  const rawWithoutPrefix = rawTrimmed.replace(IMAGE_PREFIX_TAG_RE, "").trim();
  const unwrapped = rawWithoutPrefix
    .replace(/^@/, "")
    .replace(/^["'`<]+|["'`>]+$/g, "")
    .trim();

  // Whole-line local image path (including unquoted macOS screenshot names containing spaces).
  // When code masking modified this line (e.g. a backtick span or partial fence), never treat it as standalone.
  const lineWasMasked = effectiveLine !== line;
  // Rescans on trimmed substrings (`rawWithoutPrefix`) must NOT reuse whole-line `preMaskedLine` offsets.
  const subOpts: LineImageMatchOptions =
    opts.preMaskedLine !== undefined
      ? { ignoreInlineCode: opts.ignoreInlineCode, relativeMarkdownOnly: opts.relativeMarkdownOnly }
      : opts;
  if (
    !lineWasMasked &&
    STANDALONE_SPACED_PATH_RE.test(unwrapped) &&
    !/^https?:\/\//i.test(unwrapped) &&
    !unwrapped.startsWith("//")
  ) {
    const target = cleanImageTarget(unescapeShellSpaces(unwrapped));
    if (target && (!opts.relativeMarkdownOnly || isAbsoluteImageTarget(target))) {
      // Ensure this isn't actually two space-separated image paths glued together.
      const multiHits = extractOrderedMatchesFromLine(rawWithoutPrefix, subOpts);
      if (multiHits.length > 1) {
        const residual = stripMatchedSpans(rawWithoutPrefix, multiHits);
        if (!residual) {
          return { targets: multiHits.map((h) => h.target), standalone: true };
        }
      }
      return { targets: [target], standalone: true };
    }
  }

  const hits = extractOrderedMatchesFromLine(line, opts);
  if (hits.length === 0) return { targets: [], standalone: false };

  if (lineWasMasked) {
    return {
      targets: hits.map((h) => h.target),
      standalone: false,
    };
  }

  const residual = stripMatchedSpans(rawWithoutPrefix, extractOrderedMatchesFromLine(rawWithoutPrefix, subOpts));
  return {
    targets: hits.map((h) => h.target),
    standalone: residual.length === 0,
  };
}

function stripMatchedSpans(text: string, spans: Array<{ index: number; end: number }>): string {
  let out = "";
  let pos = 0;
  for (const s of spans) {
    if (s.index > pos) out += text.slice(pos, s.index);
    pos = Math.max(pos, s.end);
  }
  if (pos < text.length) out += text.slice(pos);
  return out
    .replace(/^[\s,.;:()[\]<>@"'`-]+|[\s,.;:()[\]<>@"'`-]+$/g, "")
    .trim();
}

function trimBlankBoundaryLinesFast(raw: string): string {
  const text = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf("\n", start);
    const lineEnd = nl < 0 ? len : nl;
    let nonWs = false;
    for (let i = start; i < lineEnd; i += 1) {
      const code = text.charCodeAt(i);
      if (code !== 32 && code !== 9 && code !== 12 && code !== 11 && code !== 0xfeff) {
        nonWs = true;
        break;
      }
    }
    if (nonWs) break;
    if (nl < 0) return "";
    start = nl + 1;
  }
  let end = len;
  while (end > start) {
    const nl = text.lastIndexOf("\n", end - 1);
    const lineStart = nl < 0 ? start : nl + 1;
    let nonWs = false;
    for (let i = lineStart; i < end; i += 1) {
      const code = text.charCodeAt(i);
      if (code !== 32 && code !== 9 && code !== 12 && code !== 11 && code !== 0xfeff) {
        nonWs = true;
        break;
      }
    }
    if (nonWs) break;
    if (nl < 0) return "";
    end = nl;
  }
  return start === 0 && end === len ? text : text.slice(start, end);
}

export interface ToolStepImageLike {
  name?: string;
  category?: string;
  input?: unknown;
  summary?: string;
  result?: { output?: string } | null;
}

const TOOL_FILE_INPUT_KEYS = [
  "file_path",
  "filePath",
  "path",
  "Path",
  "target_file",
  "TargetFile",
  "AbsolutePath",
  "absolutePath",
  "file",
  "filename",
] as const;

const TOOL_PARTIAL_FILE_KEY_RE =
  /"(?:file_path|filePath|path|Path|target_file|TargetFile|AbsolutePath|absolutePath|file|filename)"\s*:\s*"((?:\\.|[^"])*)"/i;

const EXPLICIT_MEDIA_TOOL_RE =
  /(?:^|[._:/-])(?:screenshot|screen_?shot|capture_(?:web|adb|native|desktop)?_?screen(?:shot)?|take_?screenshot|generate_?image|image_?gen(?:erator)?|edit_?image|render_?image|save_?image|browser_?screenshot|snap(?:shot)?_?image)(?:$|[._:/-])/i;

const IMAGE_SUBAGENT_TYPE_RE = /(?:^|[_-])image[-_]?gen(?:erator)?(?:$|[_-])/i;

function extractStructuredToolFilePath(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return extractStructuredToolFilePath(parsed);
        }
      } catch {
        const m = TOOL_PARTIAL_FILE_KEY_RE.exec(trimmed);
        if (m?.[1]) {
          return m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim() || null;
        }
      }
    }
    return null;
  }
  if (typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of TOOL_FILE_INPUT_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function isImageGeneratorSubagentInput(input: unknown): boolean {
  if (input == null) return false;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        return isImageGeneratorSubagentInput(JSON.parse(trimmed));
      } catch {
        return /"(?:TypeName|typeName|subagent_type)"\s*:\s*"image[-_]?gen/i.test(trimmed);
      }
    }
    return false;
  }
  if (typeof input !== "object" || Array.isArray(input)) return false;
  const obj = input as Record<string, unknown>;
  for (const key of ["TypeName", "typeName", "subagent_type", "agentType"] as const) {
    const val = obj[key];
    if (typeof val === "string" && IMAGE_SUBAGENT_TYPE_RE.test(val.trim())) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts inline image previews ONLY when a tool step genuinely reads, writes, captures, or generates an image.
 *
 * Never scrapes raw shell (`run`), search (`rg`/`grep`/`find`), web, or text-file bodies: doing so turns
 * arbitrary grep hits, test titles (`docs/brand/logo.svg`), or paths from another `cd <worktree>` into
 * phantom image cards resolved against a mismatched session `cwd`.
 */
export function extractToolStepImages(step: ToolStepImageLike): string[] {
  const category = (step.category ?? "").trim().toLowerCase();
  const name = (step.name ?? "").trim().toLowerCase();

  if (category === "read" || category === "edit") {
    const explicitPath = extractStructuredToolFilePath(step.input);
    if (explicitPath !== null) {
      const cleaned = cleanImageTarget(unescapeShellSpaces(explicitPath));
      return cleaned ? [cleaned] : [];
    }
    if (step.summary) {
      const { targets, standalone } = inspectLineImages(step.summary);
      if (standalone && targets.length > 0) return targets;
    }
    return [];
  }

  if (category === "run" || category === "search" || category === "web") {
    return [];
  }

  const isExplicitMediaTool =
    EXPLICIT_MEDIA_TOOL_RE.test(name) ||
    (category === "agent" && isImageGeneratorSubagentInput(step.input));

  if (!isExplicitMediaTool) {
    return [];
  }

  const output = step.result?.output;
  if (!output) return [];
  return extractImageTargets([output]).filter((target) => isAbsoluteImageTarget(target));
}

export function extractImageTargets(sources: Array<string | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (target: string) => {
    if (seen.has(target) || out.length >= INLINE_IMAGE_LIMIT) return;
    seen.add(target);
    out.push(target);
  };
  for (const src of sources) {
    if (!src || !hasPotentialImageExt(src)) continue;
    const lines = src.indexOf("\r") === -1 ? src.split("\n") : src.replace(/\r\n?/g, "\n").split("\n");
    for (const line of lines) {
      if (!hasPotentialImageExt(line)) continue;
      const { targets } = inspectLineImages(line);
      for (const t of targets) {
        add(t);
        if (out.length >= INLINE_IMAGE_LIMIT) return out;
      }
    }
  }
  return out;
}

/**
 * Splits a message into ordered `text` and `images` segments so every local image
 * appears at the exact position of its absolute path / markdown image reference.
 * Consecutive standalone image-path lines are grouped into a single inline strip.
 */
export function parseMessageImageSegments(
  rawText: string,
  opts: {
    respectCodeFences?: boolean;
    splitInlinePaths?: boolean;
    ignoreInlineCode?: boolean;
    relativeMarkdownOnly?: boolean;
    maskUnclosedInlineCode?: boolean;
    limit?: number;
  } = {},
): ParsedMessageImageSegments {
  if (!rawText) return { segments: [], targets: [], hasInlineImages: false };
  if (!hasPotentialImageExt(rawText)) {
    const trimmed = trimBlankBoundaryLinesFast(rawText);
    return {
      segments: trimmed ? [{ kind: "text", text: trimmed }] : [],
      targets: [],
      hasInlineImages: false,
    };
  }
  const limit = opts.limit ?? INLINE_IMAGE_LIMIT;
  const respectCodeFences = Boolean(opts.respectCodeFences);
  const splitInlinePaths = Boolean(opts.splitInlinePaths);
  const ignoreInlineCode = Boolean(opts.ignoreInlineCode);
  const maskUnclosedInlineCode = Boolean(opts.maskUnclosedInlineCode);
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const maskedLines =
    respectCodeFences || ignoreInlineCode
      ? maskMarkdownCode(normalized, {
          respectCodeFences,
          ignoreInlineCode,
          maskUnclosedInlineCode,
        }).split("\n")
      : null;

  const segments: MessageImageSegment[] = [];
  const allTargets: string[] = [];
  const seenAll = new Set<string>();
  let textBuf: string[] = [];

  const flushText = (beforeImage = false) => {
    if (!textBuf.length) return;
    // Trim leading/trailing empty boundary lines around inserted image strips,
    // while keeping intentional inner blank lines intact.
    let start = 0, end = textBuf.length;
    while (start < end && !textBuf[start]!.trim()) start += 1;
    while (end > start && !textBuf[end - 1]!.trim()) end -= 1;
    if (start < end) {
      const prev = segments.at(-1), lines = textBuf.slice(start, end);
      const joined = respectCodeFences && !splitInlinePaths && (beforeImage || prev?.kind === "images")
        ? joinImageBoundaryText(lines) : lines.join("\n");
      if (prev?.kind === "text") prev.text += "\n" + joined;
      else segments.push({ kind: "text", text: joined });
    }
    textBuf = [];
  };

  const pushImages = (targets: string[], replacedLine: boolean) => {
    const fresh: string[] = [];
    for (const t of targets) {
      if (allTargets.length >= limit) break;
      if (!seenAll.has(t)) {
        seenAll.add(t);
        allTargets.push(t);
        fresh.push(t);
      }
    }
    if (!fresh.length) return;
    const prev = segments[segments.length - 1];
    if (prev?.kind === "images" && Boolean(prev.replacedLine) === replacedLine) {
      prev.targets.push(...fresh);
    } else {
      segments.push({ kind: "images", targets: fresh, replacedLine });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const preMaskedLine = maskedLines ? maskedLines[i]! : undefined;
    if (preMaskedLine !== undefined && !preMaskedLine.trim()) {
      textBuf.push(line);
      continue;
    }

    const lineOpts: LineImageMatchOptions = {
      ignoreInlineCode,
      relativeMarkdownOnly: Boolean(opts.relativeMarkdownOnly),
      ...(preMaskedLine !== undefined && preMaskedLine !== line ? { preMaskedLine } : {}),
    };
    const { targets, standalone } = inspectLineImages(line, lineOpts);
    if (targets.length === 0) {
      textBuf.push(line);
      continue;
    }

    if (standalone) {
      // Only replace standalone line if we still have room under the cap; otherwise leave text untouched.
      const hasRoom = targets.some((t) => !seenAll.has(t) && allTargets.length < limit);
      if (hasRoom) {
        flushText(true);
        pushImages(targets, true);
      } else if (targets.every((t) => seenAll.has(t))) {
        // Duplicate of an already-emitted image on a standalone line: keep order without double-showing path.
        flushText();
      } else {
        textBuf.push(line);
      }
    } else if (splitInlinePaths) {
      // User messages: split mixed lines right at each image path so every image appears at its exact position
      // (e.g. `/path/image-10.png？这里面没有删除按钮` renders `[image]` then `？这里面没有删除按钮`).
      const hits = extractOrderedMatchesFromLine(line, lineOpts);
      if (hits.length > 0) {
        let cursor = 0;
        for (const h of hits) {
          let spanStart = h.index;
          let spanEnd = h.end;
          // Consume matching enclosing backticks/quotes/angle brackets (e.g. `` `docs/a.png` `` -> clean split).
          const openCh = spanStart > cursor ? line[spanStart - 1] : "";
          const closeCh = spanEnd < line.length ? line[spanEnd] : "";
          if (
            (openCh === "`" && closeCh === "`") ||
            (openCh === '"' && closeCh === '"') ||
            (openCh === "'" && closeCh === "'") ||
            (openCh === "<" && closeCh === ">")
          ) {
            spanStart -= 1;
            spanEnd += 1;
          }
          const prefix = line.slice(cursor, spanStart).trim();
          if (prefix) textBuf.push(prefix);
          const hasRoom = !seenAll.has(h.target) && allTargets.length < limit;
          if (hasRoom) {
            flushText();
            pushImages([h.target], true);
          } else {
            textBuf.push(line.slice(spanStart, spanEnd));
          }
          cursor = spanEnd;
        }
        const tail = line.slice(cursor).trim();
        if (tail) textBuf.push(tail);
      } else {
        textBuf.push(line);
        flushText();
        pushImages(targets, false);
      }
    } else {
      textBuf.push(line);
      flushText(true);
      pushImages(targets, false);
    }
  }

  flushText();
  return {
    segments,
    targets: allTargets,
    hasInlineImages: allTargets.length > 0,
  };
}

export function formatAttachmentPlaceholder(kind: string, index: number): string {
  return `[${kind === "image" ? "图片" : kind === "video" ? "视频" : "文件"} #${index}]`;
}

/** Parses a staged placeholder (`[视频 #2]`) into its label and number, or null for any other text. */
export function parseAttachmentPlaceholder(placeholder?: string): { label: string; kind: AttachmentTokenKind; index: number } | null {
  if (!placeholder) return null;
  const m = /^\[(图片|视频|文件) #(\d+)\]$/.exec(placeholder.trim());
  if (!m?.[1] || !m[2]) return null;
  const n = Number(m[2]);
  return Number.isFinite(n) && n > 0 ? { label: m[1], kind: tokenKindOf(m[1]), index: n } : null;
}

export function extractAttachmentPlaceholderNumber(placeholder?: string): number | null {
  return parseAttachmentPlaceholder(placeholder)?.index ?? null;
}

export function nextAttachmentPlaceholderIndex(
  existingPlaceholders: ReadonlyArray<string | undefined>,
  text: string,
): number {
  let max = 0;
  for (const p of existingPlaceholders) {
    const n = extractAttachmentPlaceholderNumber(p);
    if (n !== null && n > max) max = n;
  }
  for (const m of text.matchAll(ATTACHMENT_PLACEHOLDER_RE)) {
    const n = Number(m[2]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/**
 * Inserts one or more attachment placeholders (`[图片 #1]`, `[文件 #2]`) inline at
 * `[selectionStart, selectionEnd]` without forcing unwanted newlines, keeping the caret on the same line.
 */
export function insertAttachmentPlaceholders(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  placeholders: readonly string[],
): { text: string; caret: number } {
  if (!placeholders.length) return { text, caret: selectionEnd };
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const block = placeholders.join(" ");
  const lead = before.length > 0 && !/[\s\n]$/.test(before) ? " " : "";
  const trail = after.length === 0 || !/^[\s\n]/.test(after) ? " " : "";
  const inserted = `${lead}${block}${trail}`;
  const nextText = `${before}${inserted}${after}`;
  const caret = before.length + lead.length + block.length + trail.length;
  return { text: nextText, caret };
}

/** Removes a specific attachment placeholder token from composer text without leaving orphan spaces or blank lines. */
export function removeAttachmentPlaceholder(text: string, placeholder?: string): string {
  if (!placeholder || !text.includes(placeholder)) return text;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === placeholder) {
      continue;
    }
    if (line.includes(placeholder)) {
      const startsWithToken = line.trimStart().startsWith(placeholder);
      let cleaned = line
        .split(placeholder)
        .join("")
        .replace(/[ \t]{2,}/g, " ")
        .trimEnd();
      if (startsWithToken) cleaned = cleaned.replace(/^[ \t]+/, "");
      if (cleaned.trim()) out.push(cleaned);
    } else {
      out.push(line);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, (m) => (m.length > 1 ? "\n" : ""));
}

/** Strips composer inline attachment placeholders (`[图片 #n]`, `[文件 #n]`) for message reconciliation. */
export function stripAttachmentPlaceholders(text: string): string {
  if (!text) return "";
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const stripped = line.replace(ATTACHMENT_PLACEHOLDER_RE, "").replace(/[ \t]{2,}/g, " ").trimEnd();
    if (stripped !== line && !stripped.trim()) continue;
    out.push(stripped);
  }
  return out.join("\n").trim();
}

/**
 * Replaces inline attachment placeholders (`[图片 #1]`, `[文件 #2]`) in-place with their
 * resolved host paths; any attachments whose placeholder is absent or was deleted are
 * appended at the end on their own lines so no attachment is ever lost.
 */
export function composeTextWithAttachments(
  text: string,
  entries: ReadonlyArray<AttachmentPlacementEntry>,
): string {
  let out = text.replace(/\r\n?/g, "\n");
  const trailing: string[] = [];
  for (const entry of entries) {
    const cleanPath = entry.path.trim();
    if (!cleanPath) continue;
    const token = entry.placeholder?.trim();
    if (token && out.includes(token)) {
      const inlinePath = /\s/.test(cleanPath) && !/^["'].*["']$/.test(cleanPath) ? `"${cleanPath}"` : cleanPath;
      out = out.split(token).join(inlinePath);
    } else {
      trailing.push(cleanPath);
    }
  }
  const trimmed = out.trim();
  return [trimmed, ...trailing].filter(Boolean).join("\n");
}

/**
 * Parses an optimistic outgoing message into ordered `text` and `images` segments so
 * pasted/dropped images appear inline at their exact placeholder or path positions
 * immediately upon send, matching the persisted ChatTimeline render with zero layout jump.
 */
export function parseOutgoingMessageSegments(
  rawText: string,
  attachments: readonly OutgoingAttachmentLike[],
  uploadedPaths?: readonly string[],
  placeholders?: ReadonlyArray<string | undefined>,
): ParsedOutgoingDisplay {
  const consumedAttachmentIds = new Set<string>();
  const consumedPaths = new Set<string>();
  if (!rawText) {
    return { segments: [], hasInlineImages: false, consumedAttachmentIds, consumedPaths };
  }

  const byPlaceholder = new Map<
    string,
    { att?: OutgoingAttachmentLike; path?: string }
  >();
  const count = Math.max(attachments.length, uploadedPaths?.length ?? 0, placeholders?.length ?? 0);
  for (let i = 0; i < count; i += 1) {
    const att = attachments[i];
    const token = (att?.placeholder ?? placeholders?.[i])?.trim();
    const path = uploadedPaths?.[i]?.trim() || att?.hostRef?.trim();
    if (token) {
      byPlaceholder.set(token, { att, path });
    }
  }

  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  const segments: OutgoingDisplaySegment[] = [];
  let textBuf: string[] = [];
  let hasInlineImages = false;
  let hasInlineVideos = false;

  const flushText = () => {
    if (!textBuf.length) return;
    let start = 0;
    let end = textBuf.length;
    while (start < end && !textBuf[start]!.trim()) start += 1;
    while (end > start && !textBuf[end - 1]!.trim()) end -= 1;
    if (start < end) {
      const joined = textBuf.slice(start, end).join("\n");
      const prev = segments[segments.length - 1];
      if (prev?.kind === "text") prev.text = `${prev.text}\n${joined}`;
      else segments.push({ kind: "text", text: joined });
    }
    textBuf = [];
  };

  const pushItems = (items: OutgoingVisualItem[], replacedLine: boolean) => {
    if (!items.length) return;
    hasInlineImages = true;
    const prev = segments[segments.length - 1];
    if (prev?.kind === "images" && Boolean(prev.replacedLine) === replacedLine) {
      prev.items.push(...items);
    } else {
      segments.push({ kind: "images", items: [...items], replacedLine });
    }
  };

  const pushVideoItems = (items: OutgoingVideoItem[], replacedLine: boolean) => {
    if (!items.length) return;
    hasInlineVideos = true;
    const prev = segments[segments.length - 1];
    if (prev?.kind === "videos" && Boolean(prev.replacedLine) === replacedLine) {
      prev.items.push(...items);
    } else {
      segments.push({ kind: "videos", items: [...items], replacedLine });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const exactPlaceholder = byPlaceholder.get(trimmed);
    if (exactPlaceholder) {
      const { att, path } = exactPlaceholder;
      const isImg = att ? att.kind === "image" : Boolean(path && IMAGE_EXT_RE.test(path));
      const isVid = att ? att.kind === "video" : Boolean(path && VIDEO_EXT_RE.test(path));
      if (isImg) {
        flushText();
        if (att?.previewUrl) {
          consumedAttachmentIds.add(att.id);
          if (path) consumedPaths.add(path);
          pushItems([{ kind: "preview", id: att.id, url: att.previewUrl, name: att.name }], true);
        } else if (path) {
          if (att) consumedAttachmentIds.add(att.id);
          consumedPaths.add(path);
          pushItems([{ kind: "path", target: path }], true);
        }
        continue;
      }
      if (isVid) {
        flushText();
        if (att?.previewUrl) {
          consumedAttachmentIds.add(att.id);
          if (path) consumedPaths.add(path);
          pushVideoItems(
            [{ kind: "preview", id: att.id, url: att.previewUrl, name: att.name, ...(path ? { target: path } : {}), ...(att.size ? { size: att.size } : {}) }],
            true,
          );
        } else if (path) {
          if (att) consumedAttachmentIds.add(att.id);
          consumedPaths.add(path);
          pushVideoItems([{ kind: "path", target: path, ...(att?.name ? { name: att.name } : {}), ...(att?.size ? { size: att.size } : {}) }], true);
        }
        continue;
      }
      // Non-media file placeholder: show clean filename/path in text while waiting for echo.
      textBuf.push(path || att?.name || trimmed);
      continue;
    }

    // Inline placeholder(s) mixed on the same line with prose: preserve exact left-to-right order
    const tokenHits: Array<{
      index: number;
      end: number;
      token: string;
      att?: OutgoingAttachmentLike;
      path?: string;
    }> = [];
    for (const [token, entry] of byPlaceholder.entries()) {
      let searchFrom = 0;
      while (searchFrom < line.length) {
        const idx = line.indexOf(token, searchFrom);
        if (idx < 0) break;
        tokenHits.push({ index: idx, end: idx + token.length, token, ...entry });
        searchFrom = idx + token.length;
      }
    }
    if (tokenHits.length > 0) {
      tokenHits.sort((a, b) => a.index - b.index || b.end - a.end);
      let cursor = 0;
      for (const h of tokenHits) {
        if (h.index < cursor) continue;
        const prefix = line.slice(cursor, h.index).trim();
        if (prefix) textBuf.push(prefix);
        const { att, path } = h;
        const isImg = att ? att.kind === "image" : Boolean(path && IMAGE_EXT_RE.test(path));
        const isVid = att ? att.kind === "video" : Boolean(path && VIDEO_EXT_RE.test(path));
        if (isImg) {
          flushText();
          if (att?.previewUrl) {
            consumedAttachmentIds.add(att.id);
            if (path) consumedPaths.add(path);
            pushItems([{ kind: "preview", id: att.id, url: att.previewUrl, name: att.name }], true);
          } else if (path) {
            if (att) consumedAttachmentIds.add(att.id);
            consumedPaths.add(path);
            pushItems([{ kind: "path", target: path }], true);
          }
        } else if (isVid) {
          flushText();
          if (att?.previewUrl) {
            consumedAttachmentIds.add(att.id);
            if (path) consumedPaths.add(path);
            pushVideoItems(
              [{ kind: "preview", id: att.id, url: att.previewUrl, name: att.name, ...(path ? { target: path } : {}), ...(att.size ? { size: att.size } : {}) }],
              true,
            );
          } else if (path) {
            if (att) consumedAttachmentIds.add(att.id);
            consumedPaths.add(path);
            pushVideoItems([{ kind: "path", target: path, ...(att?.name ? { name: att.name } : {}), ...(att?.size ? { size: att.size } : {}) }], true);
          }
        } else {
          textBuf.push(path || att?.name || h.token);
        }
        cursor = h.end;
      }
      const tail = line.slice(cursor).trim();
      if (tail) textBuf.push(tail);
      continue;
    }

    // Raw local video paths pasted directly into composer text
    const vidLine = inspectLineVideos(line);
    if (vidLine.targets.length > 0 && inspectLineImages(line).targets.length === 0) {
      if (vidLine.standalone) {
        const items: OutgoingVideoItem[] = vidLine.targets.map((t) => {
          consumedPaths.add(t);
          return { kind: "path", target: t };
        });
        flushText();
        pushVideoItems(items, true);
      } else {
        const hits = extractOrderedVideoMatchesFromLine(line);
        if (hits.length > 0) {
          let cursor = 0;
          for (const h of hits) {
            const prefix = line.slice(cursor, h.index).trim();
            if (prefix) textBuf.push(prefix);
            consumedPaths.add(h.target);
            flushText();
            pushVideoItems([{ kind: "path", target: h.target }], true);
            cursor = h.end;
          }
          const tail = line.slice(cursor).trim();
          if (tail) textBuf.push(tail);
        } else {
          const items: OutgoingVideoItem[] = vidLine.targets.map((t) => {
            consumedPaths.add(t);
            return { kind: "path", target: t };
          });
          textBuf.push(line);
          flushText();
          pushVideoItems(items, false);
        }
      }
      continue;
    }

    // Raw local image paths pasted directly into composer text (exact inline order)
    const { targets, standalone } = inspectLineImages(line);
    if (targets.length > 0) {
      if (standalone) {
        const items: OutgoingVisualItem[] = targets.map((t) => {
          consumedPaths.add(t);
          return { kind: "path", target: t };
        });
        flushText();
        pushItems(items, true);
      } else {
        const hits = extractOrderedMatchesFromLine(line);
        if (hits.length > 0) {
          let cursor = 0;
          for (const h of hits) {
            const prefix = line.slice(cursor, h.index).trim();
            if (prefix) textBuf.push(prefix);
            consumedPaths.add(h.target);
            flushText();
            pushItems([{ kind: "path", target: h.target }], true);
            cursor = h.end;
          }
          const tail = line.slice(cursor).trim();
          if (tail) textBuf.push(tail);
        } else {
          const items: OutgoingVisualItem[] = targets.map((t) => {
            consumedPaths.add(t);
            return { kind: "path", target: t };
          });
          textBuf.push(line);
          flushText();
          pushItems(items, false);
        }
      }
      continue;
    }

    textBuf.push(line);
  }

  flushText();
  return {
    segments,
    hasInlineImages,
    ...(hasInlineVideos ? { hasInlineVideos: true } : {}),
    consumedAttachmentIds,
    consumedPaths,
  };
}
