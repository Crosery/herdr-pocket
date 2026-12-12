/**
 * Zero-dependency pure-JS file preview & lightbox math engine for Mobile (Hermes + Node.js).
 *
 * Capabilities:
 * - RFC 1951 `inflateRaw` (stored, fixed Huffman, dynamic Huffman) with zip-bomb bounds
 * - PKZIP central-directory reader with total uncompressed ceiling
 * - Spreadsheet parsers: CSV / TSV / PSV, JSON / JSONL, XLSX, ODS, legacy XLS (BIFF8 / HTML / XML)
 * - Document parsers: DOCX, ODT, RTF, legacy DOC (OLE2 WordDocument), and HTML-to-blocks (`previewHtml`)
 * - Presentation parser: PPTX (titles, bullets, tables, embedded data-URI images)
 * - PDF page counter & JSON pretty formatter
 * - Lightbox zoom / pan / rotation / gallery index math
 */

// ---------------------------------------------------------------------------
// Named Limits & Constants
// ---------------------------------------------------------------------------

/** Maximum total uncompressed bytes permitted while inflating ZIP/Office entries. */
export const MOBILE_PREVIEW_MAX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
/** Maximum central-directory entries scanned from a ZIP container. */
export const MOBILE_PREVIEW_MAX_ZIP_ENTRIES = 4_096;
/** Maximum remote binary file size auto-fetched via `files.readChunk` for in-app preview. */
export const MOBILE_BINARY_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
/** Per-chunk byte size requested from `files.readChunk` when hydrating truncated binaries. */
export const MOBILE_BINARY_CHUNK_REQUEST_BYTES = 512 * 1024;
/** Maximum embedded media size converted into an inline data URI for DOCX/ODT/PPTX. */
export const MOBILE_PREVIEW_MAX_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024;
/** Maximum rows retained per parsed table sheet to keep mobile memory bounded. */
export const MOBILE_PREVIEW_MAX_TABLE_ROWS = 50_000;
/** Maximum columns retained per parsed table sheet. */
export const MOBILE_PREVIEW_MAX_TABLE_COLS = 1_024;
/** Maximum document blocks emitted by fallback/HTML document parsers. */
export const MOBILE_PREVIEW_MAX_DOC_BLOCKS = 5_000;
/** Maximum JSON source bytes pretty-printed automatically. */
export const MOBILE_PREVIEW_MAX_JSON_FORMAT_CHARS = 2 * 1024 * 1024;

/** Lightbox zoom bounds and presets (relative to the fitted image viewport). */
export const MOBILE_LIGHTBOX_MIN_ZOOM = 0.5;
export const MOBILE_LIGHTBOX_MAX_ZOOM = 8;
export const MOBILE_LIGHTBOX_FIT_ZOOM = 1;
export const MOBILE_LIGHTBOX_DOUBLE_TAP_ZOOM = 2.5;
export const MOBILE_LIGHTBOX_ZOOM_EPSILON = 0.01;
export const MOBILE_LIGHTBOX_ROTATION_STEP_DEG = 90;
export const MOBILE_LIGHTBOX_FULL_ROTATION_DEG = 360;
export const MOBILE_LIGHTBOX_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 6, 8] as const;

// ---------------------------------------------------------------------------
// Shared Preview Data Structures (Desktop-parity)
// ---------------------------------------------------------------------------

export type MobilePreviewKind =
  | "image"
  | "svg"
  | "table"
  | "doc"
  | "slides"
  | "pdf"
  | "html"
  | "json"
  | "markdown"
  | "audio"
  | "video"
  | "code"
  | "binary";

export interface TableSheetData {
  name: string;
  columns: string[];
  rows: string[][];
}

export interface TablePreviewData {
  sheets: TableSheetData[];
  truncated: boolean;
  parseMs: number;
}

export interface DocRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  color?: string;
  href?: string;
}

export type DocBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; runs: DocRun[] }
  | {
      kind: "paragraph";
      runs: DocRun[];
      align?: "left" | "center" | "right";
      listLevel?: number;
      ordered?: boolean;
    }
  | { kind: "table"; rows: Array<Array<{ runs: DocRun[]; colspan?: number }>> }
  | { kind: "image"; src: string; alt?: string };

export interface DocPreviewData {
  blocks: DocBlock[];
  mediaUrls: string[];
  parseMs: number;
}

export interface SlidePreviewItem {
  index: number;
  title: string;
  bullets: string[];
  tables: string[][][];
  images: string[];
}

export interface SlidePreviewData {
  slides: SlidePreviewItem[];
  mediaUrls: string[];
  parseMs: number;
}

export interface JsonPreviewInfo {
  formatted: string;
  valid: boolean;
  summary: string;
  kind: "object" | "array" | "primitive" | "invalid";
}

export interface LightboxSize {
  w: number;
  h: number;
}

export interface LightboxPoint {
  x: number;
  y: number;
}

export interface LightboxViewState {
  scale: number;
  x: number;
  y: number;
}

interface XmlNode {
  tag: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now: () => number } }).performance;
  return perf ? perf.now() : Date.now();
}

// ---------------------------------------------------------------------------
// File Extension, Preview Kind & MIME Classification
// ---------------------------------------------------------------------------

const RASTER_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "heic", "heif"]);
const TABLE_TEXT_EXTS = new Set(["csv", "tsv", "psv", "jsonl", "ndjson"]);
const TABLE_BINARY_EXTS = new Set(["xlsx", "xls", "ods"]);
const DOC_BINARY_EXTS = new Set(["docx", "odt", "doc"]);
const SLIDE_BINARY_EXTS = new Set(["pptx"]);
const HTML_EXTS = new Set(["html", "htm"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v", "mkv", "avi", "ogv", "mpg", "mpeg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma"]);

const PREVIEW_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  psv: "text/plain",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  txt: "text/plain",
};

export function getFileExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0] ?? "";
  const base = clean.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isMobileImagePath(filePath: string, mime?: string | null): boolean {
  const ext = getFileExtension(filePath);
  if (ext === "svg") return false;
  if (RASTER_IMAGE_EXTS.has(ext)) return true;
  const cleanMime = mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  return cleanMime.startsWith("image/") && cleanMime !== "image/svg+xml";
}

export function isMobileSvgPath(filePath: string, mime?: string | null): boolean {
  if (getFileExtension(filePath) === "svg") return true;
  return (mime?.split(";")[0]?.trim().toLowerCase() ?? "") === "image/svg+xml";
}

export function isMobileTablePath(filePath: string): boolean {
  const ext = getFileExtension(filePath);
  return TABLE_TEXT_EXTS.has(ext) || TABLE_BINARY_EXTS.has(ext);
}

export function isMobileBinaryTablePath(filePath: string): boolean {
  return TABLE_BINARY_EXTS.has(getFileExtension(filePath));
}

export function isMobileDocPath(filePath: string): boolean {
  const ext = getFileExtension(filePath);
  return DOC_BINARY_EXTS.has(ext) || ext === "rtf";
}

export function isMobileSlidePath(filePath: string): boolean {
  return SLIDE_BINARY_EXTS.has(getFileExtension(filePath));
}

export function isMobilePdfPath(filePath: string, mime?: string | null): boolean {
  if (getFileExtension(filePath) === "pdf") return true;
  return (mime?.split(";")[0]?.trim().toLowerCase() ?? "") === "application/pdf";
}

export function isMobileHtmlPath(filePath: string): boolean {
  return HTML_EXTS.has(getFileExtension(filePath));
}

export function isMobileJsonPath(filePath: string): boolean {
  return getFileExtension(filePath) === "json";
}

export function inferMobilePreviewMime(filePath: string, fallbackMime?: string | null): string {
  const clean = fallbackMime?.split(";")[0]?.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  const ext = getFileExtension(filePath);
  return PREVIEW_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function detectMobilePreviewKind(
  filePath: string,
  opts?: { mime?: string | null; language?: string | null; binary?: boolean; kind?: string | null },
): MobilePreviewKind {
  const ext = getFileExtension(filePath);
  const lang = opts?.language?.toLowerCase() ?? "";
  const mime = opts?.mime?.split(";")[0]?.trim().toLowerCase() ?? "";

  if (VIDEO_EXTS.has(ext) || opts?.kind === "video" || mime.startsWith("video/")) return "video";
  if (AUDIO_EXTS.has(ext) || opts?.kind === "audio" || mime.startsWith("audio/")) return "audio";
  if (isMobileSvgPath(filePath, mime)) return "svg";
  if (isMobileImagePath(filePath, mime) || opts?.kind === "image") return "image";
  if (isMobilePdfPath(filePath, mime) || opts?.kind === "pdf") return "pdf";
  if (TABLE_BINARY_EXTS.has(ext) || TABLE_TEXT_EXTS.has(ext) || opts?.kind === "spreadsheet") return "table";
  if (DOC_BINARY_EXTS.has(ext) || ext === "rtf" || opts?.kind === "document") return "doc";
  if (SLIDE_BINARY_EXTS.has(ext) || opts?.kind === "presentation") return "slides";
  if (HTML_EXTS.has(ext) || lang === "html") return "html";
  if (MARKDOWN_EXTS.has(ext) || lang === "md" || lang === "markdown" || lang === "mdx") return "markdown";
  if (ext === "json" || lang === "json") return "json";
  if (opts?.binary) return "binary";
  return "code";
}

export function needsBinaryBytesForPreview(
  filePath: string,
  opts?: { mime?: string | null; kind?: string | null; binary?: boolean },
): boolean {
  const ext = getFileExtension(filePath);
  if (TABLE_BINARY_EXTS.has(ext) || DOC_BINARY_EXTS.has(ext) || SLIDE_BINARY_EXTS.has(ext)) {
    return true;
  }
  if (isMobilePdfPath(filePath, opts?.mime) || opts?.kind === "pdf") return true;
  if (isMobileImagePath(filePath, opts?.mime) || opts?.kind === "image") return true;
  return false;
}

export function shouldChunkFetchBinaryPreview(
  slice: { binary: boolean; truncated: boolean; size: number; base64?: string; previewHtml?: string },
  filePath: string,
  opts?: { mime?: string | null; kind?: string | null },
): boolean {
  if (!slice.binary) return false;
  if (!Number.isFinite(slice.size) || slice.size <= 0 || slice.size > MOBILE_BINARY_PREVIEW_MAX_BYTES) {
    return false;
  }
  if (!needsBinaryBytesForPreview(filePath, opts)) return false;
  // Legacy .doc already satisfied by host-side converted previewHtml does not require full binary download.
  if (getFileExtension(filePath) === "doc" && slice.previewHtml && slice.previewHtml.trim().length > 0) {
    return false;
  }
  return slice.truncated || !slice.base64;
}

// ---------------------------------------------------------------------------
// Pure-JS Base64 & Text Decoders (Hermes + Node.js safe)
// ---------------------------------------------------------------------------

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_DECODE_TABLE = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) {
    table[B64_ALPHABET.charCodeAt(i)] = i;
  }
  // URL-safe aliases
  table[45] = 62; // '-'
  table[95] = 63; // '_'
  return table;
})();

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const len = b64.length;
  if (len === 0) return new Uint8Array(0);
  // Count valid base64 chars ignoring whitespace & '=' padding.
  let validCount = 0;
  for (let i = 0; i < len; i += 1) {
    const code = b64.charCodeAt(i);
    if (code < 256 && B64_DECODE_TABLE[code]! >= 0) validCount += 1;
  }
  const outLen = (validCount * 3) >>> 2;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i += 1) {
    const code = b64.charCodeAt(i);
    if (code >= 256) continue;
    const val = B64_DECODE_TABLE[code]!;
    if (val < 0) continue;
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outPos < outLen) {
        out[outPos++] = (acc >>> bits) & 0xff;
      }
    }
  }
  return outPos === outLen ? out : out.subarray(0, outPos);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const parts: string[] = [];
  const CHUNK_TRIPLETS = 16_383; // multiple of 3 for fast chunked joining
  for (let start = 0; start < len; start += CHUNK_TRIPLETS) {
    const end = Math.min(len, start + CHUNK_TRIPLETS);
    let chunk = "";
    let i = start;
    while (i + 2 < end) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      chunk +=
        B64_ALPHABET[(n >>> 18) & 63]! +
        B64_ALPHABET[(n >>> 12) & 63]! +
        B64_ALPHABET[(n >>> 6) & 63]! +
        B64_ALPHABET[n & 63]!;
      i += 3;
    }
    const rem = end - i;
    if (rem === 1) {
      const n = bytes[i]! << 16;
      chunk += B64_ALPHABET[(n >>> 18) & 63]! + B64_ALPHABET[(n >>> 12) & 63]! + "==";
    } else if (rem === 2) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
      chunk +=
        B64_ALPHABET[(n >>> 18) & 63]! +
        B64_ALPHABET[(n >>> 12) & 63]! +
        B64_ALPHABET[(n >>> 6) & 63]! +
        "=";
    }
    parts.push(chunk);
  }
  return parts.join("");
}

/** Rotate cached `TextDecoder` instances at 256 MiB to stay far below WebKit's 2 GiB cumulative RangeError cliff. */
const MOBILE_TEXT_DECODER_ROTATE_BYTES = 256 * 1024 * 1024;

interface RotatingMobileDecoder {
  decode(bytes: Uint8Array): string | null;
}

function createRotatingMobileDecoder(label: string, fatal: boolean): RotatingMobileDecoder | null {
  if (typeof TextDecoder === "undefined") return null;
  let dec: TextDecoder | null;
  try {
    dec = new TextDecoder(label, fatal ? { fatal: true } : undefined);
  } catch {
    return null;
  }
  let bytesDecoded = 0;
  const recreate = (): TextDecoder | null => {
    try {
      return new TextDecoder(label, fatal ? { fatal: true } : undefined);
    } catch {
      return null;
    }
  };
  return {
    decode(bytes: Uint8Array): string | null {
      if (!dec || bytesDecoded + bytes.byteLength > MOBILE_TEXT_DECODER_ROTATE_BYTES) {
        dec = recreate();
        bytesDecoded = 0;
      }
      if (!dec) return null;
      try {
        const out = dec.decode(bytes);
        bytesDecoded += bytes.byteLength;
        return out;
      } catch (err) {
        // For fatal UTF-8 decoders, TypeError indicates genuinely invalid UTF-8 bytes; only RangeError is a wedged decoder.
        if (fatal && err instanceof TypeError) return null;
        dec = recreate();
        bytesDecoded = 0;
        if (!dec) return null;
        try {
          const out = dec.decode(bytes);
          bytesDecoded = bytes.byteLength;
          return out;
        } catch {
          dec = null;
          return null;
        }
      }
    },
  };
}

const UTF8_DECODER = createRotatingMobileDecoder("utf-8", false);
const UTF8_FATAL_DECODER = createRotatingMobileDecoder("utf-8", true);
const GB18030_DECODER = createRotatingMobileDecoder("gb18030", false);

function decodeUtf8Pure(bytes: Uint8Array, fatal: boolean): string | null {
  const parts: string[] = [];
  let buf = "";
  const len = bytes.length;
  let i = 0;
  const flush = () => {
    if (buf.length >= 4096) {
      parts.push(buf);
      buf = "";
    }
  };
  while (i < len) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      buf += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= len) {
        if (fatal) return null;
        buf += "\ufffd";
        break;
      }
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) {
        if (fatal) return null;
        buf += "\ufffd";
        continue;
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) {
        if (fatal) return null;
        buf += "\ufffd";
      } else {
        buf += String.fromCharCode(cp);
      }
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= len) {
        if (fatal) return null;
        buf += "\ufffd";
        break;
      }
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        if (fatal) return null;
        buf += "\ufffd";
        continue;
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        if (fatal) return null;
        buf += "\ufffd";
      } else {
        buf += String.fromCharCode(cp);
      }
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= len) {
        if (fatal) return null;
        buf += "\ufffd";
        break;
      }
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        if (fatal) return null;
        buf += "\ufffd";
        continue;
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        if (fatal) return null;
        buf += "\ufffd";
      } else {
        const adj = cp - 0x10000;
        buf += String.fromCharCode(0xd800 + (adj >>> 10), 0xdc00 + (adj & 0x3ff));
      }
    } else {
      if (fatal) return null;
      buf += "\ufffd";
    }
    flush();
  }
  if (buf) parts.push(buf);
  return parts.join("");
}

export function decodeUtf8(bytes: Uint8Array): string {
  if (UTF8_DECODER) {
    const out = UTF8_DECODER.decode(bytes);
    if (out !== null) return out;
  }
  return decodeUtf8Pure(bytes, false) ?? "";
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  if (UTF8_FATAL_DECODER) {
    return UTF8_FATAL_DECODER.decode(bytes);
  }
  return decodeUtf8Pure(bytes, true);
}

/** Pure-JS UTF-16LE decoder (safe on Hermes builds without ICU TextDecoder encodings). */
export function decodeUtf16Le(bytes: Uint8Array): string {
  const pairCount = bytes.length >>> 1;
  if (pairCount === 0) return "";
  const parts: string[] = [];
  const CHUNK_CHARS = 4_096;
  for (let start = 0; start < pairCount; start += CHUNK_CHARS) {
    const end = Math.min(pairCount, start + CHUNK_CHARS);
    const codes = new Array<number>(end - start);
    for (let i = start; i < end; i += 1) {
      codes[i - start] = bytes[i * 2]! | (bytes[i * 2 + 1]! << 8);
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join("");
}

/** Pure-JS Latin-1 (ISO-8859-1) byte-to-string decoder. */
export function decodeLatin1(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const parts: string[] = [];
  const CHUNK_CHARS = 4_096;
  for (let start = 0; start < len; start += CHUNK_CHARS) {
    const end = Math.min(len, start + CHUNK_CHARS);
    const codes = new Array<number>(end - start);
    for (let i = start; i < end; i += 1) {
      codes[i - start] = bytes[i]!;
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------
// Binary Little-Endian Helpers
// ---------------------------------------------------------------------------

function u16le(b: Uint8Array, off: number): number {
  return b[off]! | (b[off + 1]! << 8);
}

function u32le(b: Uint8Array, off: number): number {
  return (b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24)) >>> 0;
}

function i32le(b: Uint8Array, off: number): number {
  return b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24);
}

function f64le(b: Uint8Array, off: number): number {
  return new DataView(b.buffer, b.byteOffset + off, 8).getFloat64(0, true);
}

// ---------------------------------------------------------------------------
// Pure-JS RFC 1951 Deflate-Raw Inflater (Stored, Fixed & Dynamic Huffman)
// ---------------------------------------------------------------------------

const DEFLATE_MAX_BITS = 15;
const DEFLATE_MAX_LITLEN_CODES = 286;
const DEFLATE_MAX_DIST_CODES = 30;
const DEFLATE_EOB_SYMBOL = 256;

const DEFLATE_LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
] as const;

const DEFLATE_LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;

const DEFLATE_DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
] as const;

const DEFLATE_DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
] as const;

const DEFLATE_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;

interface CanonicalHuffman {
  counts: Int32Array;
  symbols: Uint16Array;
  maxBits: number;
}

function buildCanonicalHuffman(lengths: Uint8Array, count: number): CanonicalHuffman {
  const counts = new Int32Array(DEFLATE_MAX_BITS + 1);
  let maxBits = 0;
  for (let i = 0; i < count; i += 1) {
    const len = lengths[i]!;
    if (len > DEFLATE_MAX_BITS) {
      throw new Error("无效的 DEFLATE 哈夫曼码长");
    }
    if (len > 0) {
      counts[len] = counts[len]! + 1;
      if (len > maxBits) maxBits = len;
    }
  }

  // Validate tree is not oversubscribed.
  let left = 1;
  for (let len = 1; len <= DEFLATE_MAX_BITS; len += 1) {
    left <<= 1;
    left -= counts[len]!;
    if (left < 0) {
      throw new Error("无效的 DEFLATE 哈夫曼树（码表溢出）");
    }
  }

  const offsets = new Int32Array(DEFLATE_MAX_BITS + 1);
  let totalSymbols = 0;
  for (let len = 1; len <= DEFLATE_MAX_BITS; len += 1) {
    offsets[len] = totalSymbols;
    totalSymbols += counts[len]!;
  }

  const symbols = new Uint16Array(totalSymbols);
  for (let sym = 0; sym < count; sym += 1) {
    const len = lengths[sym]!;
    if (len > 0) {
      const idx = offsets[len]!;
      symbols[idx] = sym;
      offsets[len] = idx + 1;
    }
  }

  return { counts, symbols, maxBits };
}

const FIXED_LITLEN_TREE: CanonicalHuffman = (() => {
  const lens = new Uint8Array(288);
  for (let i = 0; i <= 143; i += 1) lens[i] = 8;
  for (let i = 144; i <= 255; i += 1) lens[i] = 9;
  for (let i = 256; i <= 279; i += 1) lens[i] = 7;
  for (let i = 280; i <= 287; i += 1) lens[i] = 8;
  return buildCanonicalHuffman(lens, 288);
})();

const FIXED_DIST_TREE: CanonicalHuffman = (() => {
  const lens = new Uint8Array(32).fill(5);
  return buildCanonicalHuffman(lens, 32);
})();

/**
 * Pure-JS RFC 1951 `inflateRaw` supporting stored (0), fixed Huffman (1), and dynamic Huffman (2)
 * blocks with strict bounds checking and zip-bomb output size ceiling.
 */
export function inflateRaw(
  raw: Uint8Array,
  maxUncompressedBytes = MOBILE_PREVIEW_MAX_UNCOMPRESSED_BYTES,
): Uint8Array {
  const maxOut = Math.max(0, Math.floor(maxUncompressedBytes));
  const rawLen = raw.length;
  if (rawLen === 0) {
    throw new Error("无效的 DEFLATE 数据流（输入为空）");
  }

  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const ensureBits = (n: number) => {
    while (bitCount < n) {
      if (bytePos >= rawLen) {
        throw new Error("DEFLATE 数据流提前截断");
      }
      bitBuf |= raw[bytePos++]! << bitCount;
      bitCount += 8;
    }
  };

  const readBits = (n: number): number => {
    if (n === 0) return 0;
    ensureBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const readBit = (): number => {
    if (bitCount === 0) {
      if (bytePos >= rawLen) {
        throw new Error("DEFLATE 数据流提前截断");
      }
      bitBuf = raw[bytePos++]!;
      bitCount = 8;
    }
    const bit = bitBuf & 1;
    bitBuf >>>= 1;
    bitCount -= 1;
    return bit;
  };

  const alignToByteBoundary = () => {
    const drop = bitCount & 7;
    bitBuf >>>= drop;
    bitCount -= drop;
    // Rewind any whole unread bytes that were pre-buffered into bitBuf.
    const unreadBytes = bitCount >>> 3;
    bytePos -= unreadBytes;
    bitBuf = 0;
    bitCount = 0;
  };

  const decodeSymbol = (tree: CanonicalHuffman): number => {
    if (tree.maxBits === 0) {
      throw new Error("无效的 DEFLATE 哈夫曼码表（空表）");
    }
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxBits; len += 1) {
      code |= readBit();
      const count = tree.counts[len]!;
      if (code - count < first) {
        return tree.symbols[index + (code - first)]!;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("无效的 DEFLATE 哈夫曼编码");
  };

  const initialCap = Math.min(Math.max(4096, rawLen * 4), Math.max(4096, maxOut));
  let out = new Uint8Array(initialCap);
  let outPos = 0;

  const reserve = (needed: number) => {
    if (outPos + needed > maxOut) {
      throw new Error(`解压后体积超过安全预览上限（${Math.round(maxOut / (1024 * 1024))} MB）`);
    }
    if (outPos + needed <= out.length) return;
    let nextCap = out.length || 4096;
    while (nextCap < outPos + needed) {
      nextCap = Math.min(maxOut, nextCap * 2);
    }
    const grown = new Uint8Array(nextCap);
    grown.set(out.subarray(0, outPos), 0);
    out = grown;
  };

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = readBits(1);
    const blockType = readBits(2);

    if (blockType === 0) {
      // Uncompressed (stored) block
      alignToByteBoundary();
      if (bytePos + 4 > rawLen) {
        throw new Error("DEFLATE 未压缩块头部截断");
      }
      const len = raw[bytePos]! | (raw[bytePos + 1]! << 8);
      const nlen = raw[bytePos + 2]! | (raw[bytePos + 3]! << 8);
      bytePos += 4;
      if (((len ^ 0xffff) & 0xffff) !== nlen) {
        throw new Error("DEFLATE 未压缩块校验失败");
      }
      if (bytePos + len > rawLen) {
        throw new Error("DEFLATE 未压缩块数据截断");
      }
      reserve(len);
      out.set(raw.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
      continue;
    }

    let litLenTree: CanonicalHuffman;
    let distTree: CanonicalHuffman;

    if (blockType === 1) {
      litLenTree = FIXED_LITLEN_TREE;
      distTree = FIXED_DIST_TREE;
    } else if (blockType === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      if (hlit > DEFLATE_MAX_LITLEN_CODES || hdist > DEFLATE_MAX_DIST_CODES) {
        throw new Error("DEFLATE 动态块码表数量越界");
      }

      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i += 1) {
        clLens[DEFLATE_CL_ORDER[i]!] = readBits(3);
      }
      const clTree = buildCanonicalHuffman(clLens, 19);

      const totalCodes = hlit + hdist;
      const combined = new Uint8Array(totalCodes);
      let idx = 0;
      while (idx < totalCodes) {
        const sym = decodeSymbol(clTree);
        if (sym < 16) {
          combined[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) throw new Error("DEFLATE 码长重复指令缺少前值");
          const repeat = 3 + readBits(2);
          if (idx + repeat > totalCodes) throw new Error("DEFLATE 码长序列溢出");
          const prev = combined[idx - 1]!;
          for (let r = 0; r < repeat; r += 1) combined[idx++] = prev;
        } else if (sym === 17) {
          const repeat = 3 + readBits(3);
          if (idx + repeat > totalCodes) throw new Error("DEFLATE 码长零填充溢出");
          idx += repeat;
        } else if (sym === 18) {
          const repeat = 11 + readBits(7);
          if (idx + repeat > totalCodes) throw new Error("DEFLATE 码长长零填充溢出");
          idx += repeat;
        } else {
          throw new Error("无效的 DEFLATE 码长符号");
        }
      }

      if (combined[DEFLATE_EOB_SYMBOL] === 0) {
        throw new Error("DEFLATE 动态块缺少结束符号 (256)");
      }
      litLenTree = buildCanonicalHuffman(combined.subarray(0, hlit), hlit);
      distTree = buildCanonicalHuffman(combined.subarray(hlit, totalCodes), hdist);
    } else {
      throw new Error("无效的 DEFLATE 块类型 (3)");
    }

    // Decode Huffman-coded literals and LZ77 length/distance back-references
    while (true) {
      const sym = decodeSymbol(litLenTree);
      if (sym < DEFLATE_EOB_SYMBOL) {
        reserve(1);
        out[outPos++] = sym;
      } else if (sym === DEFLATE_EOB_SYMBOL) {
        break;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx < 0 || lenIdx >= DEFLATE_LEN_BASE.length) {
          throw new Error("无效的 DEFLATE 长度编码");
        }
        const length = DEFLATE_LEN_BASE[lenIdx]! + readBits(DEFLATE_LEN_EXTRA[lenIdx]!);
        const distSym = decodeSymbol(distTree);
        if (distSym < 0 || distSym >= DEFLATE_DIST_BASE.length) {
          throw new Error("无效的 DEFLATE 距离编码");
        }
        const distance = DEFLATE_DIST_BASE[distSym]! + readBits(DEFLATE_DIST_EXTRA[distSym]!);
        if (distance > outPos) {
          throw new Error("DEFLATE 回溯距离超出已输出边界");
        }
        reserve(length);
        let src = outPos - distance;
        if (distance >= length) {
          out.copyWithin(outPos, src, src + length);
          outPos += length;
        } else {
          for (let k = 0; k < length; k += 1) {
            out[outPos++] = out[src++]!;
          }
        }
      }
    }
  }

  return out.subarray(0, outPos);
}

// ---------------------------------------------------------------------------
// PKZIP Container Extractor (Stored + Deflate-Raw, Zip-Bomb Guarded)
// ---------------------------------------------------------------------------

export function unzipEntries(
  bytes: Uint8Array,
  filter?: (name: string) => boolean,
  maxTotalUncompressedBytes = MOBILE_PREVIEW_MAX_UNCOMPRESSED_BYTES,
): Map<string, Uint8Array> {
  if (bytes.length < 22) throw new Error("无效的压缩文档（文件过短）");

  const minEocd = Math.max(0, bytes.length - 65_557);
  let eocdOff = -1;
  for (let i = bytes.length - 22; i >= minEocd; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error("无法识别的 ZIP/Office 文档结构");

  const totalEntries = Math.min(MOBILE_PREVIEW_MAX_ZIP_ENTRIES, u16le(bytes, eocdOff + 10));
  const cdSize = u32le(bytes, eocdOff + 12);
  const cdOffset = u32le(bytes, eocdOff + 16);
  const cdEnd = Math.min(bytes.length, cdOffset + cdSize);

  const out = new Map<string, Uint8Array>();
  let cursor = cdOffset;
  let seen = 0;
  let totalUncompressed = 0;

  while (cursor + 46 <= cdEnd && seen < totalEntries) {
    if (u32le(bytes, cursor) !== 0x02014b50) break;
    const method = u16le(bytes, cursor + 10);
    const compSize = u32le(bytes, cursor + 20);
    const nameLen = u16le(bytes, cursor + 28);
    const extraLen = u16le(bytes, cursor + 30);
    const commentLen = u16le(bytes, cursor + 32);
    const lfhOffset = u32le(bytes, cursor + 42);
    if (cursor + 46 + nameLen > cdEnd) break;
    const name = decodeUtf8(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    seen += 1;

    if (name.endsWith("/") || (filter && !filter(name))) continue;
    if (lfhOffset + 30 > bytes.length || u32le(bytes, lfhOffset) !== 0x04034b50) continue;

    const lfhNameLen = u16le(bytes, lfhOffset + 26);
    const lfhExtraLen = u16le(bytes, lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart > bytes.length) continue;
    const dataEnd = Math.min(bytes.length, dataStart + compSize);
    const slice = bytes.subarray(dataStart, dataEnd);

    const remainingBudget = maxTotalUncompressedBytes - totalUncompressed;
    if (remainingBudget <= 0) {
      throw new Error("压缩文档解压总大小超过安全预览上限");
    }

    if (method === 0) {
      if (slice.length > remainingBudget) {
        throw new Error("压缩文档解压总大小超过安全预览上限");
      }
      totalUncompressed += slice.length;
      out.set(name, slice);
    } else if (method === 8) {
      const inflated = inflateRaw(slice, remainingBudget);
      totalUncompressed += inflated.length;
      out.set(name, inflated);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Fast Non-DOM XML Parser
// ---------------------------------------------------------------------------

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos|nbsp);/g, (_m, ent: string) => {
    if (ent[0] === "#") {
      const code =
        ent[1] === "x" || ent[1] === "X"
          ? Number.parseInt(ent.slice(2), 16)
          : Number.parseInt(ent.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "amp") return "&";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent === "nbsp") return " ";
    return "";
  });
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!raw || !raw.includes("=")) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const val = decodeXmlEntities(m[2] ?? m[3] ?? "");
    const full = m[1]!;
    attrs[full] = val;
    const colon = full.indexOf(":");
    if (colon >= 0) {
      const short = full.slice(colon + 1);
      if (!(short in attrs)) attrs[short] = val;
    }
  }
  return attrs;
}

function localTagName(tag: string): string {
  const colon = tag.indexOf(":");
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}

export function parseXmlNodes(xml: string): XmlNode {
  const root: XmlNode = { tag: "#root", local: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = decodeXmlEntities(xml.slice(i));
      if (tail) stack[stack.length - 1]!.text += tail;
      break;
    }
    if (lt > i) {
      const txt = decodeXmlEntities(xml.slice(i, lt));
      const top = stack[stack.length - 1]!;
      if (top.children.length === 0) {
        top.text += txt;
      } else if (txt) {
        top.children.push({ tag: "#text", local: "#text", attrs: {}, children: [], text: txt });
      }
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const data = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      const top = stack[stack.length - 1]!;
      if (top.children.length === 0) top.text += data;
      else top.children.push({ tag: "#text", local: "#text", attrs: {}, children: [], text: data });
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml[lt + 1] === "?" || xml[lt + 1] === "!") {
      const gt = xml.indexOf(">", lt + 2);
      i = gt < 0 ? len : gt + 1;
      continue;
    }

    let gt = -1;
    let quote = "";
    for (let k = lt + 1; k < len; k += 1) {
      const c = xml[k]!;
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === ">") {
        gt = k;
        break;
      }
    }
    if (gt < 0) break;

    const inside = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inside) continue;

    if (inside[0] === "/") {
      const closeName = inside.slice(1).trim();
      const closeLocal = localTagName(closeName);
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s]!.tag === closeName || stack[s]!.local === closeLocal) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClose = inside.endsWith("/");
    const body = selfClose ? inside.slice(0, -1).trimEnd() : inside;
    let sp = -1;
    for (let k = 0; k < body.length; k += 1) {
      const c = body[k]!;
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        sp = k;
        break;
      }
    }
    const tag = sp < 0 ? body : body.slice(0, sp);
    const attrRaw = sp < 0 ? "" : body.slice(sp + 1);
    const node: XmlNode = {
      tag,
      local: localTagName(tag),
      attrs: parseXmlAttrs(attrRaw),
      children: [],
      text: "",
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

function xmlText(node: XmlNode): string {
  if (node.children.length === 0) return node.text;
  let out = node.text;
  for (const child of node.children) out += xmlText(child);
  return out;
}

function xmlChildren(node: XmlNode, local: string): XmlNode[] {
  return node.children.filter((c) => c.local === local);
}

function xmlFindAll(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (child.local === local) out.push(child);
    if (child.children.length > 0) xmlFindAll(child, local, out);
  }
  return out;
}

function xmlFindFirst(node: XmlNode, local: string): XmlNode | undefined {
  for (const child of node.children) {
    if (child.local === local) return child;
    if (child.children.length > 0) {
      const hit = xmlFindFirst(child, local);
      if (hit) return hit;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Delimited Text (CSV / TSV / PSV) & Tabular JSON / JSONL
// ---------------------------------------------------------------------------

function sniffDelimiter(sample: string): string {
  const candidates = ["\t", ",", ";", "|"];
  const lines = sample.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 8);
  if (!lines.length) return ",";

  let best = ",";
  let bestScore = -1;
  for (const d of candidates) {
    const counts: number[] = [];
    for (const line of lines) {
      let count = 0;
      let inQ = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (ch === '"') inQ = !inQ;
        else if (!inQ && ch === d) count += 1;
      }
      counts.push(count);
    }
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;
    const avg = nonZero.reduce((a, b) => a + b, 0) / lines.length;
    const min = Math.min(...counts);
    const max = Math.max(...counts);
    const consistency = min === max ? 2 : 1;
    const score = avg * consistency + (d === "\t" ? 0.1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

function buildSheetFromRawRows(name: string, rawRows: string[][]): TableSheetData {
  if (rawRows.length === 0) return { name, columns: ["列 1"], rows: [] };
  const first = rawRows[0]!;
  let maxCols = first.length;
  const sampleLimit = Math.min(rawRows.length, 200);
  for (let i = 1; i < sampleLimit; i += 1) {
    if (rawRows[i]!.length > maxCols) maxCols = rawRows[i]!.length;
  }
  const colCount = Math.min(MOBILE_PREVIEW_MAX_TABLE_COLS, Math.max(1, maxCols));
  const columns = Array.from({ length: colCount }, (_, ci) => {
    const h = first[ci]?.trim();
    return h || `列 ${ci + 1}`;
  });
  const rows = rawRows.slice(1);
  return { name, columns, rows };
}

export function parseDelimitedTable(
  input: string,
  explicitDelimiter?: string,
  maxRows = MOBILE_PREVIEW_MAX_TABLE_ROWS,
): TablePreviewData {
  const t0 = nowMs();
  const raw = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = explicitDelimiter || sniffDelimiter(raw.slice(0, 8192));

  const rawRows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  let truncated = false;
  const len = raw.length;

  while (i < len) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        cell += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = "";
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && raw[i + 1] === "\n") i += 1;
      row.push(cell);
      rawRows.push(row);
      row = [];
      cell = "";
      i += 1;
      if (rawRows.length >= maxRows + 1) {
        truncated = i < len;
        break;
      }
      continue;
    }
    cell += ch;
    i += 1;
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    rawRows.push(row);
  }

  return {
    sheets: [buildSheetFromRawRows("Sheet1", rawRows)],
    truncated,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

function formatTableCellValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    const serialized = JSON.stringify(val);
    return typeof serialized === "string" ? serialized : String(val);
  } catch {
    return String(val);
  }
}

export function parseJsonTable(
  raw: string,
  isJsonLines: boolean,
  maxRows = MOBILE_PREVIEW_MAX_TABLE_ROWS,
): TablePreviewData | null {
  const t0 = nowMs();
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const items: Array<Record<string, unknown>> = [];
  let truncated = false;

  if (isJsonLines) {
    const lines = clean.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (items.length >= maxRows) {
        truncated = true;
        break;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          items.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed or trailing truncated line in streaming JSONL files.
      }
    }
    if (items.length === 0) return null;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(clean);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    for (let i = 0; i < parsed.length; i += 1) {
      if (items.length >= maxRows) {
        truncated = true;
        break;
      }
      const item = parsed[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      items.push(item as Record<string, unknown>);
    }
    if (items.length === 0) return null;
  }

  const columns: string[] = [];
  const colSet = new Set<string>();
  for (const item of items) {
    for (const key of Object.keys(item)) {
      if (!colSet.has(key) && columns.length < MOBILE_PREVIEW_MAX_TABLE_COLS) {
        colSet.add(key);
        columns.push(key);
      }
    }
  }
  if (columns.length === 0) return null;

  const hasOwn = Object.prototype.hasOwnProperty;
  const rows = items.map((item) =>
    columns.map((col) => (hasOwn.call(item, col) ? formatTableCellValue(item[col]) : "")),
  );
  return {
    sheets: [{ name: isJsonLines ? "JSONL" : "JSON", columns, rows }],
    truncated,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

export function formatJsonPreview(raw: string): JsonPreviewInfo {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (clean.length > MOBILE_PREVIEW_MAX_JSON_FORMAT_CHARS) {
    return {
      formatted: clean,
      valid: false,
      summary: "JSON 文件较大，已切换源码查看",
      kind: "invalid",
    };
  }
  try {
    const parsed = JSON.parse(clean) as unknown;
    const formatted = JSON.stringify(parsed, null, 2);
    if (Array.isArray(parsed)) {
      return { formatted, valid: true, summary: `数组 · ${parsed.length} 项`, kind: "array" };
    }
    if (parsed && typeof parsed === "object") {
      const keys = Object.keys(parsed as Record<string, unknown>).length;
      return { formatted, valid: true, summary: `对象 · ${keys} 个字段`, kind: "object" };
    }
    return { formatted, valid: true, summary: `值 (${typeof parsed})`, kind: "primitive" };
  } catch {
    return { formatted: clean, valid: false, summary: "非标准 JSON", kind: "invalid" };
  }
}

// ---------------------------------------------------------------------------
// XLSX, ODS & Legacy XLS Spreadsheets
// ---------------------------------------------------------------------------

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    const upper = code >= 97 ? code - 32 : code;
    if (upper < 65 || upper > 90) break;
    idx = idx * 26 + (upper - 64);
  }
  return Math.max(0, idx - 1);
}

function isBuiltinDateFormatId(numFmtId: number): boolean {
  return (numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47);
}

function looksLikeDateFormatCode(code: string): boolean {
  const clean = code.replace(/\[[^\]]*\]|"[^"]*"|\\./g, "").toLowerCase();
  return /[ymd]/.test(clean) && !/^[#0.,;%e+\-\s]+$/.test(clean);
}

function formatExcelSerialDate(serial: number): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return String(serial);
  const adjusted = serial > 59 ? serial - 1 : serial;
  const epochMs = Date.UTC(1899, 11, 31) + Math.round(adjusted * 86_400_000);
  const d = new Date(epochMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = d.getUTCHours();
  const min = d.getUTCMinutes();
  if (hh === 0 && min === 0) return `${yyyy}-${mm}-${dd}`;
  return `${yyyy}-${mm}-${dd} ${String(hh).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function normalizeZipTarget(baseDir: string, target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (target.startsWith("/")) return clean;
  if (!baseDir) return clean;
  const parts = `${baseDir}/${clean}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}

function normalizeSparseGrid(
  grid: string[][],
  sheetName: string,
  rowLimit = MOBILE_PREVIEW_MAX_TABLE_ROWS,
): { sheet: TableSheetData; truncated: boolean } {
  let lastNonEmptyRow = -1;
  let maxCols = 1;
  for (let r = 0; r < grid.length; r += 1) {
    const row = grid[r]!;
    let nonEmpty = false;
    for (let c = row.length - 1; c >= 0; c -= 1) {
      if ((row[c] ?? "") !== "") {
        nonEmpty = true;
        if (c + 1 > maxCols) maxCols = c + 1;
        break;
      }
    }
    if (nonEmpty) lastNonEmptyRow = r;
  }
  if (lastNonEmptyRow < 0) {
    return { sheet: { name: sheetName, columns: ["列 1"], rows: [] }, truncated: false };
  }
  const cappedCols = Math.min(maxCols, MOBILE_PREVIEW_MAX_TABLE_COLS);
  const truncated = lastNonEmptyRow + 1 > rowLimit;
  const capped = grid.slice(0, Math.min(lastNonEmptyRow + 1, rowLimit)).map((r) => {
    const dense = new Array<string>(cappedCols).fill("");
    for (let c = 0; c < Math.min(r.length, cappedCols); c += 1) dense[c] = r[c] ?? "";
    return dense;
  });
  return { sheet: buildSheetFromRawRows(sheetName, capped), truncated };
}

export function parseXlsxBuffer(bytes: Uint8Array): TablePreviewData {
  const t0 = nowMs();
  const entries = unzipEntries(
    bytes,
    (name) => (name.startsWith("xl/") && name.endsWith(".xml")) || name === "xl/_rels/workbook.xml.rels",
  );

  const sharedStrings: string[] = [];
  const sstRaw = entries.get("xl/sharedStrings.xml");
  if (sstRaw) {
    const sstDoc = parseXmlNodes(decodeUtf8(sstRaw));
    const sst = xmlFindFirst(sstDoc, "sst");
    for (const si of sst ? xmlChildren(sst, "si") : xmlFindAll(sstDoc, "si")) {
      sharedStrings.push(xmlText(si));
    }
  }

  const xfIsDate: boolean[] = [];
  const stylesRaw = entries.get("xl/styles.xml");
  if (stylesRaw) {
    const stylesDoc = parseXmlNodes(decodeUtf8(stylesRaw));
    const customDateFmtIds = new Set<number>();
    for (const nf of xmlFindAll(stylesDoc, "numFmt")) {
      const id = Number.parseInt(nf.attrs.numFmtId ?? "", 10);
      const code = nf.attrs.formatCode ?? "";
      if (Number.isFinite(id) && looksLikeDateFormatCode(code)) customDateFmtIds.add(id);
    }
    const cellXfs = xmlFindFirst(stylesDoc, "cellXfs");
    if (cellXfs) {
      for (const xf of xmlChildren(cellXfs, "xf")) {
        const numFmtId = Number.parseInt(xf.attrs.numFmtId ?? "0", 10);
        xfIsDate.push(isBuiltinDateFormatId(numFmtId) || customDateFmtIds.has(numFmtId));
      }
    }
  }

  const relTargets = new Map<string, string>();
  const relRaw = entries.get("xl/_rels/workbook.xml.rels");
  if (relRaw) {
    const relDoc = parseXmlNodes(decodeUtf8(relRaw));
    for (const rel of xmlFindAll(relDoc, "Relationship")) {
      if (rel.attrs.Id && rel.attrs.Target) {
        relTargets.set(rel.attrs.Id, normalizeZipTarget("xl", rel.attrs.Target));
      }
    }
  }

  const sheetSpecs: Array<{ name: string; path: string }> = [];
  const wbRaw = entries.get("xl/workbook.xml");
  if (wbRaw) {
    const wbDoc = parseXmlNodes(decodeUtf8(wbRaw));
    const sheets = xmlFindAll(wbDoc, "sheet");
    for (let i = 0; i < sheets.length; i += 1) {
      const s = sheets[i]!;
      const name = s.attrs.name || `Sheet${i + 1}`;
      const rid = s.attrs["r:id"] ?? s.attrs.id ?? "";
      const target = relTargets.get(rid) ?? `xl/worksheets/sheet${i + 1}.xml`;
      if (entries.has(target)) sheetSpecs.push({ name, path: target });
    }
  }
  if (sheetSpecs.length === 0) {
    const fallback = Array.from(entries.keys())
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    for (let i = 0; i < fallback.length; i += 1) {
      sheetSpecs.push({ name: `Sheet${i + 1}`, path: fallback[i]! });
    }
  }

  const parsedSheets: TableSheetData[] = [];
  let anyTruncated = false;

  for (const spec of sheetSpecs) {
    const rawSheet = entries.get(spec.path);
    if (!rawSheet) continue;
    const sheetDoc = parseXmlNodes(decodeUtf8(rawSheet));
    const rowsNodes = xmlFindAll(sheetDoc, "row");
    const grid: string[][] = [];

    for (let ri = 0; ri < rowsNodes.length; ri += 1) {
      const rn = rowsNodes[ri]!;
      const rAttr = Number.parseInt(rn.attrs.r ?? "", 10);
      const rowIdx = Number.isFinite(rAttr) && rAttr > 0 ? rAttr - 1 : grid.length;
      if (rowIdx >= MOBILE_PREVIEW_MAX_TABLE_ROWS + 5) {
        anyTruncated = true;
        break;
      }
      while (grid.length <= rowIdx) grid.push([]);
      const targetRow = grid[rowIdx]!;
      let nextCol = 0;
      for (const cNode of xmlChildren(rn, "c")) {
        const ref = cNode.attrs.r ?? "";
        const letters = /^[A-Za-z]+/.exec(ref)?.[0] ?? "";
        const colIdx = letters ? colLettersToIndex(letters) : nextCol;
        nextCol = colIdx + 1;
        if (colIdx >= MOBILE_PREVIEW_MAX_TABLE_COLS) continue;
        while (targetRow.length <= colIdx) targetRow.push("");

        const cellType = cNode.attrs.t ?? "n";
        const styleIdx = Number.parseInt(cNode.attrs.s ?? "-1", 10);
        const vNode = xmlChildren(cNode, "v")[0];
        const vText = vNode ? xmlText(vNode) : "";

        let val = "";
        if (cellType === "s") {
          const sIdx = Number.parseInt(vText, 10);
          val = sharedStrings[sIdx] ?? "";
        } else if (cellType === "inlineStr") {
          const isNode = xmlChildren(cNode, "is")[0];
          val = isNode ? xmlText(isNode) : xmlText(cNode);
        } else if (cellType === "b") {
          val = vText === "1" ? "TRUE" : "FALSE";
        } else if (cellType === "str" || cellType === "e") {
          val = vText;
        } else if (vText !== "" && styleIdx >= 0 && xfIsDate[styleIdx]) {
          const num = Number.parseFloat(vText);
          val = Number.isFinite(num) ? formatExcelSerialDate(num) : vText;
        } else {
          val = vText;
        }
        targetRow[colIdx] = val;
      }
    }
    const normalized = normalizeSparseGrid(grid, spec.name);
    if (normalized.truncated) anyTruncated = true;
    parsedSheets.push(normalized.sheet);
  }

  return {
    sheets: parsedSheets.length ? parsedSheets : [{ name: "Sheet1", columns: ["列 1"], rows: [] }],
    truncated: anyTruncated,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

export function parseOdsBuffer(bytes: Uint8Array): TablePreviewData {
  const t0 = nowMs();
  const entries = unzipEntries(bytes, (name) => name === "content.xml");
  const contentRaw = entries.get("content.xml");
  if (!contentRaw) throw new Error("ODS 缺少 content.xml");
  const doc = parseXmlNodes(decodeUtf8(contentRaw));
  const tableNodes = xmlFindAll(doc, "table");
  const sheets: TableSheetData[] = [];
  let anyTruncated = false;

  for (let ti = 0; ti < tableNodes.length; ti += 1) {
    const tbl = tableNodes[ti]!;
    const name = tbl.attrs.name || `Sheet${ti + 1}`;
    const grid: string[][] = [];
    for (const tr of xmlChildren(tbl, "table-row")) {
      const row: string[] = [];
      for (const tc of tr.children) {
        if (tc.local !== "table-cell" && tc.local !== "covered-table-cell") continue;
        const rep = Math.min(256, Math.max(1, Number.parseInt(tc.attrs["number-columns-repeated"] ?? "1", 10) || 1));
        const val =
          tc.attrs["date-value"] ??
          tc.attrs.value ??
          xmlChildren(tc, "p")
            .map((p) => xmlText(p))
            .join("\n");
        if (!val && rep > 16) continue;
        for (let k = 0; k < rep && row.length < MOBILE_PREVIEW_MAX_TABLE_COLS; k += 1) row.push(val);
      }
      if (row.some((c) => c !== "")) grid.push(row);
      else if (grid.length > 0 && grid.length < 20_000) grid.push([]);
      if (grid.length >= MOBILE_PREVIEW_MAX_TABLE_ROWS) {
        anyTruncated = true;
        break;
      }
    }
    const normalized = normalizeSparseGrid(grid, name);
    if (normalized.truncated) anyTruncated = true;
    sheets.push(normalized.sheet);
  }

  return {
    sheets: sheets.length ? sheets : [{ name: "Sheet1", columns: ["列 1"], rows: [] }],
    truncated: anyTruncated,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// OLE2 Compound File Binary Reader (.xls & legacy .doc fallback)
// ---------------------------------------------------------------------------

function readOle2Streams(bytes: Uint8Array): Map<string, Uint8Array> | null {
  if (bytes.length < 512) return null;
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== sig[i]) return null;
  }

  const sectorShift = u16le(bytes, 30);
  const miniSectorShift = u16le(bytes, 32);
  const sectorSize = 1 << Math.min(12, Math.max(9, sectorShift));
  const miniSectorSize = 1 << Math.min(9, Math.max(6, miniSectorShift));
  const firstDirSect = i32le(bytes, 48);
  const miniStreamCutoff = u32le(bytes, 56) || 4096;
  const firstMiniFatSect = i32le(bytes, 60);
  const numDifat = u32le(bytes, 72);
  let nextDifat = i32le(bytes, 68);

  const sectorOffset = (sec: number) => 512 + sec * sectorSize;

  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const s = i32le(bytes, 76 + i * 4);
    if (s >= 0) fatSectors.push(s);
  }
  let difatLoops = 0;
  while (nextDifat >= 0 && difatLoops < Math.min(numDifat, 128)) {
    const off = sectorOffset(nextDifat);
    if (off + sectorSize > bytes.length) break;
    const entriesPerSect = sectorSize / 4 - 1;
    for (let i = 0; i < entriesPerSect; i += 1) {
      const s = i32le(bytes, off + i * 4);
      if (s >= 0) fatSectors.push(s);
    }
    nextDifat = i32le(bytes, off + entriesPerSect * 4);
    difatLoops += 1;
  }

  const fat: number[] = [];
  for (const fsIdx of fatSectors) {
    const off = sectorOffset(fsIdx);
    if (off + sectorSize > bytes.length) continue;
    for (let k = 0; k < sectorSize; k += 4) fat.push(i32le(bytes, off + k));
  }

  const readChain = (start: number, expectedLen?: number): Uint8Array => {
    const chunks: Uint8Array[] = [];
    let cur = start;
    const seen = new Set<number>();
    let total = 0;
    while (cur >= 0 && cur < fat.length && !seen.has(cur)) {
      seen.add(cur);
      const off = sectorOffset(cur);
      if (off >= bytes.length) break;
      const take = Math.min(sectorSize, bytes.length - off);
      chunks.push(bytes.subarray(off, off + take));
      total += take;
      if (expectedLen !== undefined && total >= expectedLen) break;
      cur = fat[cur]!;
    }
    const out = new Uint8Array(expectedLen !== undefined ? Math.min(total, expectedLen) : total);
    let pos = 0;
    for (const c of chunks) {
      const rem = out.length - pos;
      if (rem <= 0) break;
      const take = Math.min(c.length, rem);
      out.set(c.subarray(0, take), pos);
      pos += take;
    }
    return out;
  };

  const dirBytes = readChain(firstDirSect);
  const entries: Array<{ name: string; type: number; start: number; size: number }> = [];
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const nameLen = Math.min(64, u16le(dirBytes, off + 64));
    const type = dirBytes[off + 66]!;
    if (type === 0 || nameLen < 2) continue;
    const name = decodeUtf16Le(dirBytes.subarray(off, off + nameLen - 2));
    const start = i32le(dirBytes, off + 116);
    const size = u32le(dirBytes, off + 120);
    entries.push({ name, type, start, size });
  }

  const rootEntry = entries.find((e) => e.type === 5);
  const miniStream = rootEntry && rootEntry.start >= 0 ? readChain(rootEntry.start, rootEntry.size) : new Uint8Array(0);
  const miniFatBytes = firstMiniFatSect >= 0 ? readChain(firstMiniFatSect) : new Uint8Array(0);
  const miniFat: number[] = [];
  for (let k = 0; k + 4 <= miniFatBytes.length; k += 4) miniFat.push(i32le(miniFatBytes, k));

  const readMiniChain = (start: number, expectedLen: number): Uint8Array => {
    const out = new Uint8Array(expectedLen);
    let cur = start;
    let pos = 0;
    const seen = new Set<number>();
    while (cur >= 0 && cur < miniFat.length && pos < expectedLen && !seen.has(cur)) {
      seen.add(cur);
      const off = cur * miniSectorSize;
      if (off >= miniStream.length) break;
      const take = Math.min(miniSectorSize, miniStream.length - off, expectedLen - pos);
      out.set(miniStream.subarray(off, off + take), pos);
      pos += take;
      cur = miniFat[cur]!;
    }
    return out;
  };

  const streams = new Map<string, Uint8Array>();
  for (const e of entries) {
    if (e.type !== 2 || e.start < 0 || e.size === 0) continue;
    const data =
      e.size < miniStreamCutoff && miniStream.length > 0
        ? readMiniChain(e.start, e.size)
        : readChain(e.start, e.size);
    streams.set(e.name, data);
  }
  return streams;
}

function decodeRkNumber(rk: number): number {
  const div100 = (rk & 0x01) !== 0;
  const isInt = (rk & 0x02) !== 0;
  let val: number;
  if (isInt) {
    val = rk >> 2;
  } else {
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(0, 0, true);
    dv.setUint32(4, rk & 0xfffffffc, true);
    val = dv.getFloat64(0, true);
  }
  return div100 ? val / 100 : val;
}

function readBiffString(stream: Uint8Array, pos: number, lenBytes: 1 | 2): { text: string; next: number } {
  if (pos + lenBytes >= stream.length) return { text: "", next: stream.length };
  const charCount = lenBytes === 2 ? u16le(stream, pos) : stream[pos]!;
  pos += lenBytes;
  if (pos >= stream.length) return { text: "", next: stream.length };
  const flags = stream[pos]!;
  pos += 1;
  const highByte = (flags & 0x01) !== 0;
  const hasRich = (flags & 0x08) !== 0;
  const hasExt = (flags & 0x04) !== 0;
  let richRuns = 0;
  let extSize = 0;
  if (hasRich) {
    richRuns = u16le(stream, pos);
    pos += 2;
  }
  if (hasExt) {
    extSize = u32le(stream, pos);
    pos += 4;
  }
  const byteLen = charCount * (highByte ? 2 : 1);
  const end = Math.min(stream.length, pos + byteLen);
  const raw = stream.subarray(pos, end);
  const text = highByte ? decodeUtf16Le(raw) : decodeLatin1(raw);
  return { text, next: end + richRuns * 4 + extSize };
}

export function parseLegacyXlsBuffer(bytes: Uint8Array): TablePreviewData {
  const t0 = nowMs();
  const headText = decodeUtf8(bytes.subarray(0, Math.min(512, bytes.length))).trimStart();
  if (headText.startsWith("<")) {
    const full = decodeUtf8(bytes);
    if (/<tr\b/i.test(full)) {
      const grid: string[][] = [];
      for (const trMatch of full.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const row: string[] = [];
        for (const tdMatch of trMatch[1]!.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
          row.push(decodeXmlEntities(tdMatch[1]!.replace(/<[^>]+>/g, "").trim()));
        }
        if (row.length > 0) grid.push(row);
      }
      const normalized = normalizeSparseGrid(grid, "Sheet1");
      return {
        sheets: [normalized.sheet],
        truncated: normalized.truncated,
        parseMs: Number((nowMs() - t0).toFixed(2)),
      };
    }
    if (/<Worksheet\b/i.test(full)) {
      const doc = parseXmlNodes(full);
      const sheets: TableSheetData[] = [];
      for (const ws of xmlFindAll(doc, "Worksheet")) {
        const grid: string[][] = [];
        for (const r of xmlFindAll(ws, "Row")) {
          const row = xmlChildren(r, "Cell").map((c) => xmlText(c).trim());
          grid.push(row);
        }
        sheets.push(normalizeSparseGrid(grid, ws.attrs.Name || `Sheet${sheets.length + 1}`).sheet);
      }
      if (sheets.length > 0) {
        return { sheets, truncated: false, parseMs: Number((nowMs() - t0).toFixed(2)) };
      }
    }
  }

  const streams = readOle2Streams(bytes);
  const wb = streams?.get("Workbook") ?? streams?.get("Book");
  if (!wb || wb.length < 4) {
    throw new Error("无法解析该 .xls 文件结构");
  }

  const records: Array<{ id: number; off: number; data: Uint8Array }> = [];
  let p = 0;
  while (p + 4 <= wb.length) {
    const id = u16le(wb, p);
    const len = u16le(wb, p + 2);
    p += 4;
    if (p + len > wb.length) break;
    records.push({ id, off: p - 4, data: wb.subarray(p, p + len) });
    p += len;
  }

  const sheetDefs: Array<{ name: string; offset: number }> = [];
  const sst: string[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    if (rec.id === 0x0085 && rec.data.length >= 8) {
      const offset = u32le(rec.data, 0);
      const { text } = readBiffString(rec.data, 6, 1);
      sheetDefs.push({ name: text || `Sheet${sheetDefs.length + 1}`, offset });
    } else if (rec.id === 0x00fc && rec.data.length >= 8) {
      const uniqueCount = u32le(rec.data, 4);
      const segs = [rec.data.subarray(8)];
      while (i + 1 < records.length && records[i + 1]!.id === 0x003c) {
        i += 1;
        segs.push(records[i]!.data);
      }
      const total = segs.reduce((a, s) => a + s.length, 0);
      const merged = new Uint8Array(total);
      let mp = 0;
      for (const s of segs) {
        merged.set(s, mp);
        mp += s.length;
      }
      let cur = 0;
      for (let sIdx = 0; sIdx < uniqueCount && cur < merged.length; sIdx += 1) {
        const res = readBiffString(merged, cur, 2);
        sst.push(res.text);
        cur = res.next;
      }
    }
  }

  const sheetDataList: TableSheetData[] = [];
  const parseSheetFromRecIdx = (startRecIdx: number, sheetName: string): { sheet: TableSheetData; truncated: boolean } => {
    const grid: string[][] = [];
    const put = (r: number, c: number, v: string) => {
      if (r >= MOBILE_PREVIEW_MAX_TABLE_ROWS || c >= MOBILE_PREVIEW_MAX_TABLE_COLS) return;
      while (grid.length <= r) grid.push([]);
      while (grid[r]!.length <= c) grid[r]!.push("");
      grid[r]![c] = v;
    };
    let lastFormulaCell: { r: number; c: number } | null = null;
    for (let k = startRecIdx; k < records.length; k += 1) {
      const rec = records[k]!;
      if (rec.id === 0x000a) break;
      if (rec.id === 0x00fd && rec.data.length >= 10) {
        put(u16le(rec.data, 0), u16le(rec.data, 2), sst[u32le(rec.data, 6)] ?? "");
      } else if (rec.id === 0x0204 && rec.data.length >= 8) {
        const { text } = readBiffString(rec.data, 6, 2);
        put(u16le(rec.data, 0), u16le(rec.data, 2), text);
      } else if (rec.id === 0x0203 && rec.data.length >= 14) {
        put(u16le(rec.data, 0), u16le(rec.data, 2), String(f64le(rec.data, 6)));
      } else if (rec.id === 0x027e && rec.data.length >= 10) {
        put(u16le(rec.data, 0), u16le(rec.data, 2), String(decodeRkNumber(i32le(rec.data, 6))));
      } else if (rec.id === 0x00bd && rec.data.length >= 12) {
        const r = u16le(rec.data, 0);
        const cFirst = u16le(rec.data, 2);
        const count = Math.floor((rec.data.length - 6) / 6);
        for (let m = 0; m < count; m += 1) {
          put(r, cFirst + m, String(decodeRkNumber(i32le(rec.data, 4 + m * 6 + 2))));
        }
      } else if (rec.id === 0x0006 && rec.data.length >= 14) {
        const r = u16le(rec.data, 0);
        const c = u16le(rec.data, 2);
        if (rec.data[12] === 0xff && rec.data[13] === 0xff && rec.data[6] === 0) {
          lastFormulaCell = { r, c };
        } else {
          put(r, c, String(f64le(rec.data, 6)));
          lastFormulaCell = null;
        }
      } else if (rec.id === 0x0207 && lastFormulaCell) {
        const { text } = readBiffString(rec.data, 0, 2);
        put(lastFormulaCell.r, lastFormulaCell.c, text);
        lastFormulaCell = null;
      }
    }
    return normalizeSparseGrid(grid, sheetName);
  };

  let anyTruncated = false;
  for (const def of sheetDefs) {
    const startIdx = records.findIndex((r) => r.off >= def.offset);
    if (startIdx >= 0) {
      const parsed = parseSheetFromRecIdx(startIdx, def.name);
      if (parsed.truncated) anyTruncated = true;
      sheetDataList.push(parsed.sheet);
    }
  }

  return {
    sheets: sheetDataList.length ? sheetDataList : [{ name: "Sheet1", columns: ["列 1"], rows: [] }],
    truncated: anyTruncated,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// DOCX, ODT, RTF, Legacy DOC & HTML Document Parsers
// ---------------------------------------------------------------------------

function sniffImageMimeForOffice(name: string): string {
  const ext = getFileExtension(name);
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "svg") return "image/svg+xml";
  if (ext === "bmp") return "image/bmp";
  return "image/png";
}

function encodeOfficeMediaDataUri(name: string, data: Uint8Array): string | null {
  if (data.length === 0 || data.length > MOBILE_PREVIEW_MAX_EMBEDDED_IMAGE_BYTES) return null;
  const mime = sniffImageMimeForOffice(name);
  return `data:${mime};base64,${bytesToBase64(data)}`;
}

function docHeadingLevel(styleId: string): (1 | 2 | 3 | 4 | 5 | 6) | null {
  const lower = styleId.toLowerCase();
  if (lower === "title") return 1;
  if (lower === "subtitle") return 2;
  const m = /(?:heading|标题)\s*([1-6])$/i.exec(lower) ?? /^h([1-6])$/i.exec(lower);
  if (!m) return null;
  return Number.parseInt(m[1]!, 10) as 1 | 2 | 3 | 4 | 5 | 6;
}

function normalizeDocColor(raw: string | undefined): string | undefined {
  if (!raw || raw.toLowerCase() === "auto") return undefined;
  const clean = raw.replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `#${clean}`;
  return undefined;
}

function parseDocxRun(rNode: XmlNode, href?: string): DocRun[] {
  const rPr = xmlChildren(rNode, "rPr")[0];
  let bold = false;
  let italic = false;
  let underline = false;
  let strike = false;
  let code = false;
  let color: string | undefined;

  if (rPr) {
    const bNode = xmlChildren(rPr, "b")[0];
    if (bNode && bNode.attrs.val !== "0" && bNode.attrs.val !== "false") bold = true;
    const iNode = xmlChildren(rPr, "i")[0];
    if (iNode && iNode.attrs.val !== "0" && iNode.attrs.val !== "false") italic = true;
    const uNode = xmlChildren(rPr, "u")[0];
    if (uNode && uNode.attrs.val !== "none") underline = true;
    const sNode = xmlChildren(rPr, "strike")[0] ?? xmlChildren(rPr, "dstrike")[0];
    if (sNode && sNode.attrs.val !== "0" && sNode.attrs.val !== "false") strike = true;
    const colNode = xmlChildren(rPr, "color")[0];
    color = normalizeDocColor(colNode?.attrs.val);
    const fonts = xmlChildren(rPr, "rFonts")[0];
    const fontName = fonts?.attrs.ascii || fonts?.attrs.hAnsi || "";
    if (/mono|courier|consolas|menlo|code/i.test(fontName)) code = true;
  }

  let text = "";
  for (const child of rNode.children) {
    if (child.local === "t" || child.local === "delText") text += xmlText(child);
    else if (child.local === "tab") text += "\t";
    else if (child.local === "br" || child.local === "cr") text += "\n";
  }
  if (!text) return [];
  return [
    {
      text,
      ...(bold ? { bold } : {}),
      ...(italic ? { italic } : {}),
      ...(underline ? { underline } : {}),
      ...(strike ? { strike } : {}),
      ...(code ? { code } : {}),
      ...(color ? { color } : {}),
      ...(href ? { href } : {}),
    },
  ];
}

export function parseDocxBuffer(bytes: Uint8Array): DocPreviewData {
  const t0 = nowMs();
  const entries = unzipEntries(
    bytes,
    (name) =>
      name === "word/document.xml" ||
      name === "word/_rels/document.xml.rels" ||
      name === "word/numbering.xml" ||
      name.startsWith("word/media/"),
  );

  const rels = new Map<string, { target: string; external: boolean }>();
  const relRaw = entries.get("word/_rels/document.xml.rels");
  if (relRaw) {
    const relDoc = parseXmlNodes(decodeUtf8(relRaw));
    for (const r of xmlFindAll(relDoc, "Relationship")) {
      if (r.attrs.Id && r.attrs.Target) {
        rels.set(r.attrs.Id, {
          target: r.attrs.Target,
          external: r.attrs.TargetMode === "External",
        });
      }
    }
  }

  const orderedNumIds = new Set<string>();
  const numRaw = entries.get("word/numbering.xml");
  if (numRaw) {
    const numDoc = parseXmlNodes(decodeUtf8(numRaw));
    const orderedAbstractIds = new Set<string>();
    for (const abs of xmlFindAll(numDoc, "abstractNum")) {
      const fmt = xmlFindFirst(abs, "numFmt")?.attrs.val ?? "";
      if (fmt && fmt !== "bullet") orderedAbstractIds.add(abs.attrs.abstractNumId ?? "");
    }
    for (const num of xmlFindAll(numDoc, "num")) {
      const absId = xmlFindFirst(num, "abstractNumId")?.attrs.val ?? "";
      if (orderedAbstractIds.has(absId) && num.attrs.numId) orderedNumIds.add(num.attrs.numId);
    }
  }

  const mediaUrls: string[] = [];
  const mediaMap = new Map<string, string>();
  for (const [name, data] of entries) {
    if (!name.startsWith("word/media/")) continue;
    const uri = encodeOfficeMediaDataUri(name, data);
    if (!uri) continue;
    mediaUrls.push(uri);
    mediaMap.set(name, uri);
  }

  const docRaw = entries.get("word/document.xml");
  if (!docRaw) throw new Error("DOCX 缺少 word/document.xml");
  const xmlDoc = parseXmlNodes(decodeUtf8(docRaw));
  const body = xmlFindFirst(xmlDoc, "body") ?? xmlDoc;

  const parseParagraph = (pNode: XmlNode, outBlocks: DocBlock[]) => {
    const pPr = xmlChildren(pNode, "pPr")[0];
    const styleId = pPr ? (xmlChildren(pPr, "pStyle")[0]?.attrs.val ?? "") : "";
    const level = docHeadingLevel(styleId);
    const jc = pPr ? xmlChildren(pPr, "jc")[0]?.attrs.val : undefined;
    const align: "left" | "center" | "right" | undefined =
      jc === "center" ? "center" : jc === "right" ? "right" : undefined;

    const numPr = pPr ? xmlChildren(pPr, "numPr")[0] : undefined;
    const listLevel = numPr ? Number.parseInt(xmlChildren(numPr, "ilvl")[0]?.attrs.val ?? "0", 10) : undefined;
    const numId = numPr ? xmlChildren(numPr, "numId")[0]?.attrs.val : undefined;
    const ordered = numId ? orderedNumIds.has(numId) : undefined;

    const runs: DocRun[] = [];
    const embeddedImages: string[] = [];

    for (const child of pNode.children) {
      if (child.local === "r") {
        runs.push(...parseDocxRun(child));
        for (const blip of xmlFindAll(child, "blip")) {
          const rid = blip.attrs.embed ?? blip.attrs["r:embed"] ?? "";
          const rel = rels.get(rid);
          if (rel && !rel.external) {
            const full = normalizeZipTarget("word", rel.target);
            const url = mediaMap.get(full);
            if (url) embeddedImages.push(url);
          }
        }
      } else if (child.local === "hyperlink") {
        const rid = child.attrs.id ?? child.attrs["r:id"] ?? "";
        const rel = rels.get(rid);
        const href = rel?.external ? rel.target : undefined;
        for (const hr of xmlChildren(child, "r")) runs.push(...parseDocxRun(hr, href));
      }
    }

    if (runs.length > 0) {
      if (level) {
        outBlocks.push({ kind: "heading", level, runs });
      } else {
        outBlocks.push({
          kind: "paragraph",
          runs,
          ...(align ? { align } : {}),
          ...(listLevel !== undefined ? { listLevel, ordered } : {}),
        });
      }
    } else if (embeddedImages.length === 0 && !level) {
      outBlocks.push({ kind: "paragraph", runs: [{ text: "" }] });
    }
    for (const src of embeddedImages) {
      outBlocks.push({ kind: "image", src });
    }
  };

  const blocks: DocBlock[] = [];
  for (const child of body.children) {
    if (child.local === "p") {
      parseParagraph(child, blocks);
    } else if (child.local === "tbl") {
      const rows: Array<Array<{ runs: DocRun[]; colspan?: number }>> = [];
      for (const tr of xmlChildren(child, "tr")) {
        const cells: Array<{ runs: DocRun[]; colspan?: number }> = [];
        for (const tc of xmlChildren(tr, "tc")) {
          const tcPr = xmlChildren(tc, "tcPr")[0];
          const spanRaw = tcPr ? xmlChildren(tcPr, "gridSpan")[0]?.attrs.val : undefined;
          const colspan = spanRaw ? Math.max(1, Number.parseInt(spanRaw, 10) || 1) : undefined;
          const cellRuns: DocRun[] = [];
          const paras = xmlChildren(tc, "p");
          for (let pi = 0; pi < paras.length; pi += 1) {
            if (pi > 0) cellRuns.push({ text: "\n" });
            for (const c of paras[pi]!.children) {
              if (c.local === "r") cellRuns.push(...parseDocxRun(c));
              else if (c.local === "hyperlink") {
                const rid = c.attrs.id ?? c.attrs["r:id"] ?? "";
                const href = rels.get(rid)?.external ? rels.get(rid)!.target : undefined;
                for (const hr of xmlChildren(c, "r")) cellRuns.push(...parseDocxRun(hr, href));
              }
            }
          }
          cells.push({ runs: cellRuns, ...(colspan && colspan > 1 ? { colspan } : {}) });
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }

  return {
    blocks,
    mediaUrls,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

export function parseOdtBuffer(bytes: Uint8Array): DocPreviewData {
  const t0 = nowMs();
  const entries = unzipEntries(bytes, (name) => name === "content.xml" || name.startsWith("Pictures/"));
  const mediaUrls: string[] = [];
  const mediaMap = new Map<string, string>();
  for (const [name, data] of entries) {
    if (!name.startsWith("Pictures/")) continue;
    const uri = encodeOfficeMediaDataUri(name, data);
    if (!uri) continue;
    mediaUrls.push(uri);
    mediaMap.set(name, uri);
  }
  const contentRaw = entries.get("content.xml");
  if (!contentRaw) throw new Error("ODT 缺少 content.xml");
  const doc = parseXmlNodes(decodeUtf8(contentRaw));
  const textBody = xmlFindFirst(doc, "text") ?? doc;
  const blocks: DocBlock[] = [];

  const walk = (container: XmlNode, listDepth?: number) => {
    for (const child of container.children) {
      if (child.local === "h") {
        const lvl = Math.min(
          6,
          Math.max(1, Number.parseInt(child.attrs["outline-level"] ?? "1", 10) || 1),
        ) as 1 | 2 | 3 | 4 | 5 | 6;
        blocks.push({ kind: "heading", level: lvl, runs: [{ text: xmlText(child) }] });
      } else if (child.local === "p") {
        const imgs = xmlFindAll(child, "image");
        const text = xmlText(child);
        if (text || imgs.length === 0) {
          blocks.push({
            kind: "paragraph",
            runs: [{ text }],
            ...(listDepth !== undefined ? { listLevel: listDepth } : {}),
          });
        }
        for (const im of imgs) {
          const href = im.attrs.href ?? im.attrs["xlink:href"] ?? "";
          const url = mediaMap.get(href.replace(/^\/+/, ""));
          if (url) blocks.push({ kind: "image", src: url });
        }
      } else if (child.local === "list") {
        for (const item of xmlChildren(child, "list-item")) {
          walk(item, listDepth === undefined ? 0 : listDepth + 1);
        }
      } else if (child.local === "table") {
        const rows = xmlChildren(child, "table-row").map((tr) =>
          xmlChildren(tr, "table-cell").map((tc) => ({ runs: [{ text: xmlText(tc).trim() }] })),
        );
        if (rows.length > 0) blocks.push({ kind: "table", rows });
      }
    }
  };
  walk(textBody);

  return {
    blocks,
    mediaUrls,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

function decodeByteSeq(bytes: number[]): string {
  const arr = new Uint8Array(bytes);
  const utf8 = decodeUtf8Strict(arr);
  if (utf8 !== null) return utf8;
  if (GB18030_DECODER) {
    const out = GB18030_DECODER.decode(arr);
    if (out !== null) return out;
  }
  return decodeLatin1(arr);
}

export function parseRtfText(raw: string): DocPreviewData {
  const t0 = nowMs();
  const blocks: DocBlock[] = [];
  let curRuns: DocRun[] = [];
  let hexBytes: number[] = [];

  type State = { bold: boolean; italic: boolean; underline: boolean; strike: boolean; skip: boolean; uc: number };
  const stack: State[] = [{ bold: false, italic: false, underline: false, strike: false, skip: false, uc: 1 }];
  let skipChars = 0;

  const flushHex = () => {
    if (hexBytes.length === 0) return;
    const top = stack[stack.length - 1]!;
    if (!top.skip) {
      curRuns.push({
        text: decodeByteSeq(hexBytes),
        ...(top.bold ? { bold: true } : {}),
        ...(top.italic ? { italic: true } : {}),
        ...(top.underline ? { underline: true } : {}),
        ...(top.strike ? { strike: true } : {}),
      });
    }
    hexBytes = [];
  };

  const appendChar = (ch: string) => {
    flushHex();
    const top = stack[stack.length - 1]!;
    if (top.skip) return;
    const prev = curRuns[curRuns.length - 1];
    if (
      prev &&
      Boolean(prev.bold) === top.bold &&
      Boolean(prev.italic) === top.italic &&
      Boolean(prev.underline) === top.underline &&
      Boolean(prev.strike) === top.strike
    ) {
      prev.text += ch;
    } else {
      curRuns.push({
        text: ch,
        ...(top.bold ? { bold: true } : {}),
        ...(top.italic ? { italic: true } : {}),
        ...(top.underline ? { underline: true } : {}),
        ...(top.strike ? { strike: true } : {}),
      });
    }
  };

  const flushPara = () => {
    flushHex();
    blocks.push({ kind: "paragraph", runs: curRuns.length ? curRuns : [{ text: "" }] });
    curRuns = [];
  };

  const skipDest = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer", "fldinst"]);
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i]!;
    if (skipChars > 0 && ch !== "\\" && ch !== "{" && ch !== "}" && ch !== "\r" && ch !== "\n") {
      skipChars -= 1;
      i += 1;
      continue;
    }
    if (ch === "{") {
      flushHex();
      const prev = stack[stack.length - 1]!;
      stack.push({ ...prev });
      i += 1;
      continue;
    }
    if (ch === "}") {
      flushHex();
      skipChars = 0;
      if (stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      if (i >= len) break;
      const next = raw[i]!;
      if (next === "\\" || next === "{" || next === "}") {
        if (skipChars > 0) skipChars -= 1;
        else appendChar(next);
        i += 1;
        continue;
      }
      if (next === "*") {
        stack[stack.length - 1]!.skip = true;
        i += 1;
        continue;
      }
      if (next === "'") {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (skipChars > 0) skipChars -= 1;
          else hexBytes.push(Number.parseInt(hex, 16));
          i += 3;
          continue;
        }
      }
      if (next === "~") {
        if (skipChars > 0) skipChars -= 1;
        else appendChar(" ");
        i += 1;
        continue;
      }
      if (next === "\n" || next === "\r") {
        flushPara();
        i += 1;
        continue;
      }
      const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(i, i + 40));
      if (m) {
        const word = m[1]!;
        const param = m[2] !== undefined ? Number.parseInt(m[2], 10) : undefined;
        i += m[0].length;
        const top = stack[stack.length - 1]!;
        if (skipDest.has(word)) {
          top.skip = true;
        } else if (word === "par" || word === "line") {
          if (!top.skip) flushPara();
        } else if (word === "tab") {
          appendChar("\t");
        } else if (word === "b") {
          top.bold = param !== 0;
        } else if (word === "i") {
          top.italic = param !== 0;
        } else if (word === "ul") {
          top.underline = param !== 0;
        } else if (word === "ulnone") {
          top.underline = false;
        } else if (word === "strike") {
          top.strike = param !== 0;
        } else if (word === "uc" && param !== undefined) {
          top.uc = Math.max(0, param);
        } else if (word === "u" && param !== undefined) {
          const cp = param < 0 ? 65536 + param : param;
          if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff) appendChar(String.fromCodePoint(cp));
          skipChars = top.uc;
        }
        continue;
      }
      i += 1;
      continue;
    }
    appendChar(ch);
    i += 1;
  }
  flushHex();
  if (curRuns.length > 0) flushPara();

  return {
    blocks,
    mediaUrls: [],
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

export function parseLegacyDocFallback(bytes: Uint8Array): DocPreviewData {
  const t0 = nowMs();
  const streams = readOle2Streams(bytes);
  const wd = streams?.get("WordDocument");
  let extracted = "";

  if (wd && wd.length >= 0x200) {
    const flags = u16le(wd, 10);
    const tableName = (flags & 0x0200) !== 0 ? "1Table" : "0Table";
    const tbl = streams?.get(tableName);
    if (tbl && wd.length >= 0x1aa) {
      const fcClx = u32le(wd, 0x1a2);
      const lcbClx = u32le(wd, 0x1a6);
      if (fcClx + lcbClx <= tbl.length && lcbClx > 0) {
        let p = fcClx;
        const end = fcClx + lcbClx;
        while (p < end && tbl[p] === 0x01) {
          if (p + 3 > end) break;
          const cb = u16le(tbl, p + 1);
          p += 3 + cb;
        }
        if (p + 5 <= end && tbl[p] === 0x02) {
          const pcdSize = u32le(tbl, p + 1);
          const pcdStart = p + 5;
          const pieceCount = Math.floor((pcdSize - 4) / 12);
          if (pieceCount > 0 && pcdStart + (pieceCount + 1) * 4 + pieceCount * 8 <= tbl.length) {
            const chunks: string[] = [];
            const cpArrayOff = pcdStart;
            const pcdArrayOff = pcdStart + (pieceCount + 1) * 4;
            for (let pi = 0; pi < pieceCount; pi += 1) {
              const cpStart = u32le(tbl, cpArrayOff + pi * 4);
              const cpEnd = u32le(tbl, cpArrayOff + (pi + 1) * 4);
              const charCount = Math.max(0, cpEnd - cpStart);
              const rawFc = u32le(tbl, pcdArrayOff + pi * 8 + 2);
              const isCompressed = (rawFc & 0x40000000) !== 0;
              const fc = isCompressed ? (rawFc & ~0x40000000) >>> 1 : rawFc;
              const byteCount = charCount * (isCompressed ? 1 : 2);
              if (fc + byteCount <= wd.length) {
                const slice = wd.subarray(fc, fc + byteCount);
                chunks.push(isCompressed ? decodeLatin1(slice) : decodeUtf16Le(slice));
              }
            }
            extracted = chunks.join("");
          }
        }
      }
    }
  }

  if (!extracted) {
    const text = decodeUtf8(bytes.subarray(0, Math.min(bytes.length, 4096)));
    if (/^\s*</.test(text)) {
      return parseHtmlToDocBlocks(decodeUtf8(bytes));
    }
  }

  const lines = extracted
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trimEnd())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1]!.length > 0));

  return {
    blocks: lines.slice(0, MOBILE_PREVIEW_MAX_DOC_BLOCKS).map((line) => ({ kind: "paragraph", runs: [{ text: line }] })),
    mediaUrls: [],
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

/**
 * Converts host-provided `previewHtml` (or standalone `.html` files) into structured native `DocBlock[]`
 * without requiring a WebView dependency. Strips `<script>`, `<style>`, `<head>`, and unsafe image/link schemes.
 */
export function parseHtmlToDocBlocks(rawHtml: string): DocPreviewData {
  const t0 = nowMs();
  const stripped = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<(br|hr|img|meta|link|input)\b([^>]*?)(?<!\/)>/gi, "<$1$2/>");

  const doc = parseXmlNodes(stripped);
  const body = xmlFindFirst(doc, "body") ?? doc;
  const blocks: DocBlock[] = [];
  const mediaUrls: string[] = [];

  type InlineStyle = {
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    code?: boolean;
    href?: string;
  };

  const collectRuns = (node: XmlNode, style: InlineStyle, out: DocRun[]) => {
    if (node.local === "#text") {
      const normalized = node.text.replace(/\s+/g, " ");
      if (normalized) out.push({ text: normalized, ...style });
      return;
    }
    const tag = node.local.toLowerCase();
    if (tag === "br") {
      out.push({ text: "\n", ...style });
      return;
    }
    const nextStyle: InlineStyle = { ...style };
    if (tag === "b" || tag === "strong" || tag === "th") nextStyle.bold = true;
    if (tag === "i" || tag === "em") nextStyle.italic = true;
    if (tag === "u") nextStyle.underline = true;
    if (tag === "s" || tag === "del" || tag === "strike") nextStyle.strike = true;
    if (tag === "code" || tag === "kbd" || tag === "samp") nextStyle.code = true;
    if (tag === "a" && node.attrs.href && /^(?:https?|mailto|tel):/i.test(node.attrs.href.trim())) {
      nextStyle.href = node.attrs.href.trim();
    }

    if (node.text) {
      const normalized = tag === "pre" || tag === "code" ? node.text : node.text.replace(/\s+/g, " ");
      if (normalized) out.push({ text: normalized, ...nextStyle });
    }
    for (const child of node.children) {
      collectRuns(child, nextStyle, out);
    }
  };

  const trimRuns = (runs: DocRun[]): DocRun[] => {
    if (runs.length === 0) return [];
    const copy = runs.map((r) => ({ ...r }));
    copy[0]!.text = copy[0]!.text.replace(/^\s+/, "");
    copy[copy.length - 1]!.text = copy[copy.length - 1]!.text.replace(/\s+$/, "");
    return copy.filter((r) => r.text.length > 0);
  };

  const walk = (container: XmlNode, listDepth?: number, ordered?: boolean) => {
    if (blocks.length >= MOBILE_PREVIEW_MAX_DOC_BLOCKS) return;
    if (container.text.trim() && container.children.length === 0) {
      blocks.push({ kind: "paragraph", runs: [{ text: container.text.replace(/\s+/g, " ").trim() }] });
      return;
    }

    for (const child of container.children) {
      if (blocks.length >= MOBILE_PREVIEW_MAX_DOC_BLOCKS) break;
      if (child.local === "#text") {
        const clean = child.text.replace(/\s+/g, " ").trim();
        if (clean) blocks.push({ kind: "paragraph", runs: [{ text: clean }] });
        continue;
      }
      const tag = child.local.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const level = Number.parseInt(tag[1]!, 10) as 1 | 2 | 3 | 4 | 5 | 6;
        const runs: DocRun[] = [];
        collectRuns(child, {}, runs);
        const trimmed = trimRuns(runs);
        if (trimmed.length > 0) blocks.push({ kind: "heading", level, runs: trimmed });
      } else if (tag === "p" || tag === "blockquote" || tag === "pre") {
        const imgs = xmlFindAll(child, "img");
        const runs: DocRun[] = [];
        collectRuns(child, tag === "pre" ? { code: true } : {}, runs);
        const trimmed = trimRuns(runs);
        if (trimmed.length > 0) {
          blocks.push({
            kind: "paragraph",
            runs: trimmed,
            ...(listDepth !== undefined ? { listLevel: listDepth, ordered } : {}),
          });
        }
        for (const im of imgs) {
          const src = im.attrs.src?.trim() ?? "";
          if (/^(?:data:image\/|https?:\/\/)/i.test(src)) {
            mediaUrls.push(src);
            blocks.push({ kind: "image", src, ...(im.attrs.alt ? { alt: im.attrs.alt } : {}) });
          }
        }
      } else if (tag === "ul" || tag === "ol") {
        const isOrd = tag === "ol";
        const nextDepth = listDepth === undefined ? 0 : listDepth + 1;
        for (const li of xmlChildren(child, "li")) {
          const runs: DocRun[] = [];
          collectRuns(li, {}, runs);
          const trimmed = trimRuns(runs);
          if (trimmed.length > 0) {
            blocks.push({ kind: "paragraph", runs: trimmed, listLevel: nextDepth, ordered: isOrd });
          }
        }
      } else if (tag === "table") {
        const rows: Array<Array<{ runs: DocRun[]; colspan?: number }>> = [];
        for (const tr of xmlFindAll(child, "tr")) {
          const cells: Array<{ runs: DocRun[]; colspan?: number }> = [];
          for (const cellNode of tr.children) {
            const cTag = cellNode.local.toLowerCase();
            if (cTag !== "td" && cTag !== "th") continue;
            const runs: DocRun[] = [];
            collectRuns(cellNode, cTag === "th" ? { bold: true } : {}, runs);
            const span = Number.parseInt(cellNode.attrs.colspan ?? "1", 10);
            cells.push({
              runs: trimRuns(runs),
              ...(Number.isFinite(span) && span > 1 ? { colspan: span } : {}),
            });
          }
          if (cells.length > 0) rows.push(cells);
        }
        if (rows.length > 0) blocks.push({ kind: "table", rows });
      } else if (tag === "img") {
        const src = child.attrs.src?.trim() ?? "";
        if (/^(?:data:image\/|https?:\/\/)/i.test(src)) {
          mediaUrls.push(src);
          blocks.push({ kind: "image", src, ...(child.attrs.alt ? { alt: child.attrs.alt } : {}) });
        }
      } else if (
        tag === "div" ||
        tag === "section" ||
        tag === "article" ||
        tag === "main" ||
        tag === "header" ||
        tag === "footer" ||
        tag === "body"
      ) {
        const hasBlockChild = child.children.some((c) =>
          /^(?:h[1-6]|p|div|section|article|main|ul|ol|table|blockquote|pre|img|header|footer)$/i.test(c.local),
        );
        if (hasBlockChild) {
          walk(child, listDepth, ordered);
        } else {
          const runs: DocRun[] = [];
          collectRuns(child, {}, runs);
          const trimmed = trimRuns(runs);
          if (trimmed.length > 0) blocks.push({ kind: "paragraph", runs: trimmed });
        }
      } else {
        const runs: DocRun[] = [];
        collectRuns(child, {}, runs);
        const trimmed = trimRuns(runs);
        if (trimmed.length > 0) blocks.push({ kind: "paragraph", runs: trimmed });
      }
    }
  };

  walk(body);

  return {
    blocks,
    mediaUrls,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// PPTX Presentation Parser & PDF Page Counter
// ---------------------------------------------------------------------------

export function parsePptxBuffer(bytes: Uint8Array): SlidePreviewData {
  const t0 = nowMs();
  const entries = unzipEntries(
    bytes,
    (name) =>
      /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(name) ||
      name.startsWith("ppt/media/"),
  );

  const mediaUrls: string[] = [];
  const mediaMap = new Map<string, string>();
  for (const [name, data] of entries) {
    if (!name.startsWith("ppt/media/")) continue;
    const uri = encodeOfficeMediaDataUri(name, data);
    if (!uri) continue;
    mediaUrls.push(uri);
    mediaMap.set(name, uri);
  }

  const slideNames = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml/i.exec(a)?.[1] ?? "0", 10);
      const nb = Number.parseInt(/slide(\d+)\.xml/i.exec(b)?.[1] ?? "0", 10);
      return na - nb;
    });

  const slides: SlidePreviewItem[] = [];
  for (let i = 0; i < slideNames.length; i += 1) {
    const sPath = slideNames[i]!;
    const idxMatch = /slide(\d+)\.xml/i.exec(sPath);
    const index = idxMatch ? Number.parseInt(idxMatch[1]!, 10) : i + 1;

    const rels = new Map<string, string>();
    const relPath = `ppt/slides/_rels/slide${index}.xml.rels`;
    const relRaw = entries.get(relPath);
    if (relRaw) {
      const relDoc = parseXmlNodes(decodeUtf8(relRaw));
      for (const rel of xmlFindAll(relDoc, "Relationship")) {
        if (rel.attrs.Id && rel.attrs.Target) {
          rels.set(rel.attrs.Id, normalizeZipTarget("ppt/slides", rel.attrs.Target));
        }
      }
    }

    const sDoc = parseXmlNodes(decodeUtf8(entries.get(sPath)!));
    let title = "";
    const bullets: string[] = [];
    for (const sp of xmlFindAll(sDoc, "sp")) {
      const phType = xmlFindFirst(sp, "ph")?.attrs.type ?? "";
      const paras = xmlFindAll(sp, "p")
        .map((p) => xmlText(p).trim())
        .filter(Boolean);
      if (paras.length === 0) continue;
      if (!title && (phType === "title" || phType === "ctrTitle" || phType === "subTitle")) {
        title = paras[0]!;
        bullets.push(...paras.slice(1));
      } else {
        bullets.push(...paras);
      }
    }
    if (!title && bullets.length > 0) {
      title = bullets.shift()!;
    }

    const tables: string[][][] = xmlFindAll(sDoc, "tbl").map((tbl) =>
      xmlChildren(tbl, "tr").map((tr) => xmlChildren(tr, "tc").map((tc) => xmlText(tc).trim())),
    );

    const images: string[] = [];
    for (const blip of xmlFindAll(sDoc, "blip")) {
      const rid = blip.attrs.embed ?? blip.attrs["r:embed"] ?? "";
      const target = rels.get(rid);
      const url = target ? mediaMap.get(target) : undefined;
      if (url && !images.includes(url)) images.push(url);
    }

    slides.push({
      index,
      title: title || `第 ${index} 页`,
      bullets,
      tables,
      images,
    });
  }

  return {
    slides,
    mediaUrls,
    parseMs: Number((nowMs() - t0).toFixed(2)),
  };
}

/** Fast O(N) byte scan estimating PDF page count without a native PDF worker. */
export function countPdfPages(bytes: Uint8Array): number | null {
  if (bytes.length < 16) return null;
  const text = decodeLatin1(bytes);
  const pageMatches = text.match(/\/Type\s*\/Page(?![A-Za-z0-9_])/g);
  if (pageMatches && pageMatches.length > 0) return pageMatches.length;

  let maxCount = 0;
  for (const m of text.matchAll(/\/Type\s*\/Pages(?![A-Za-z0-9_])[\s\S]{0,240}?\/Count\s+(\d+)/g)) {
    const n = Number.parseInt(m[1]!, 10);
    if (Number.isFinite(n) && n > maxCount) maxCount = n;
  }
  return maxCount > 0 ? maxCount : null;
}

// ---------------------------------------------------------------------------
// Lightbox Zoom, Pan, Rotation & Gallery Math (Desktop PocketLightbox Parity)
// ---------------------------------------------------------------------------

export function normalizeRotationDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const snapped = Math.round(deg / MOBILE_LIGHTBOX_ROTATION_STEP_DEG) * MOBILE_LIGHTBOX_ROTATION_STEP_DEG;
  return ((snapped % MOBILE_LIGHTBOX_FULL_ROTATION_DEG) + MOBILE_LIGHTBOX_FULL_ROTATION_DEG) % MOBILE_LIGHTBOX_FULL_ROTATION_DEG;
}

export function clampLightboxZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return MOBILE_LIGHTBOX_FIT_ZOOM;
  return Math.min(MOBILE_LIGHTBOX_MAX_ZOOM, Math.max(MOBILE_LIGHTBOX_MIN_ZOOM, scale));
}

export function isLightboxSize(size: LightboxSize | null): size is LightboxSize {
  return Boolean(size && Number.isFinite(size.w) && size.w > 0 && Number.isFinite(size.h) && size.h > 0);
}

/** Computes fitted box dimensions inside `stage` (never enlarging small images past natural size). */
export function computeFittedImageBox(
  natural: LightboxSize | null,
  stage: LightboxSize,
  rotationDeg = 0,
): { base: LightboxSize; visual: LightboxSize; actualScale: number } {
  const safeStageW = Number.isFinite(stage.w) ? Math.max(1, stage.w) : 1;
  const safeStageH = Number.isFinite(stage.h) ? Math.max(1, stage.h) : 1;
  const rotated = normalizeRotationDeg(rotationDeg) % 180 !== 0;

  if (!isLightboxSize(natural)) {
    // The Image view is rotated after layout. Contain must fit its pre-rotation box.
    const visual = { w: safeStageW, h: safeStageH };
    const base = rotated ? { w: safeStageH, h: safeStageW } : visual;
    return { base, visual, actualScale: MOBILE_LIGHTBOX_FIT_ZOOM };
  }

  const effNatW = rotated ? natural.h : natural.w;
  const effNatH = rotated ? natural.w : natural.h;
  const fitRatio = Math.min(1, safeStageW / effNatW, safeStageH / effNatH);
  const baseW = Math.max(1, natural.w * fitRatio);
  const baseH = Math.max(1, natural.h * fitRatio);
  const visual = rotated ? { w: baseH, h: baseW } : { w: baseW, h: baseH };
  const actualScale = clampLightboxZoom(fitRatio > 0 ? 1 / fitRatio : MOBILE_LIGHTBOX_FIT_ZOOM);
  return { base: { w: baseW, h: baseH }, visual, actualScale };
}

export function stepLightboxZoom(current: number, dir: 1 | -1): number {
  const cur = clampLightboxZoom(current);
  if (dir > 0) {
    const next = MOBILE_LIGHTBOX_ZOOM_STEPS.find((s) => s > cur + 0.001);
    return next ?? MOBILE_LIGHTBOX_MAX_ZOOM;
  }
  for (let i = MOBILE_LIGHTBOX_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const s = MOBILE_LIGHTBOX_ZOOM_STEPS[i];
    if (s !== undefined && s < cur - 0.001) return s;
  }
  return MOBILE_LIGHTBOX_MIN_ZOOM;
}

/** Double-tap toggles fit (`1x`) and zoomed (`2.5x`). */
export function toggleLightboxDoubleTapScale(currentScale: number): number {
  const cur = clampLightboxZoom(currentScale);
  if (Math.abs(cur - MOBILE_LIGHTBOX_FIT_ZOOM) <= MOBILE_LIGHTBOX_ZOOM_EPSILON) {
    return MOBILE_LIGHTBOX_DOUBLE_TAP_ZOOM;
  }
  return MOBILE_LIGHTBOX_FIT_ZOOM;
}

/** Centres an axis that fits inside `stage` and bounds an overflowing axis to its edges. */
export function clampLightboxPan(
  view: LightboxViewState,
  visualFitSize: LightboxSize,
  stage: LightboxSize,
): LightboxViewState {
  const scale = clampLightboxZoom(view.scale);
  if (!isLightboxSize(visualFitSize) || !isLightboxSize(stage)) return { scale, x: 0, y: 0 };
  const limitX = Math.max(0, (visualFitSize.w * scale - stage.w) / 2);
  const limitY = Math.max(0, (visualFitSize.h * scale - stage.h) / 2);
  return {
    scale,
    x: limitX === 0 || !Number.isFinite(view.x) ? 0 : Math.min(limitX, Math.max(-limitX, view.x)),
    y: limitY === 0 || !Number.isFinite(view.y) ? 0 : Math.min(limitY, Math.max(-limitY, view.y)),
  };
}

/** Preserve the image point under the fingers, in coordinates relative to the stage centre. */
export function zoomLightboxAt(
  start: LightboxViewState,
  scale: number,
  anchor: LightboxPoint,
  target: LightboxPoint,
  visual: LightboxSize,
  stage: LightboxSize,
): LightboxViewState {
  const ratio = clampLightboxZoom(scale) / clampLightboxZoom(start.scale);
  return clampLightboxPan({
    scale,
    x: target.x - (anchor.x - start.x) * ratio,
    y: target.y - (anchor.y - start.y) * ratio,
  }, visual, stage);
}

export function canLightboxPan(scale: number, visualFitSize: LightboxSize, stage: LightboxSize): boolean {
  return visualFitSize.w * scale > stage.w + 0.5 || visualFitSize.h * scale > stage.h + 0.5;
}

export function wrapLightboxIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

export function formatLightboxZoomPercent(scale: number): string {
  return `${Math.round(clampLightboxZoom(scale) * 100)}%`;
}

export function formatLightboxMeta(parts: {
  sizeLabel?: string;
  natural?: LightboxSize | null;
  index?: number;
  count?: number;
}): string {
  const out: string[] = [];
  if (parts.sizeLabel) out.push(parts.sizeLabel);
  if (parts.natural && parts.natural.w > 0 && parts.natural.h > 0) {
    out.push(`${Math.round(parts.natural.w)} × ${Math.round(parts.natural.h)}`);
  }
  if (parts.count && parts.count > 1 && parts.index !== undefined) {
    out.push(`${wrapLightboxIndex(parts.index, parts.count) + 1} / ${parts.count}`);
  }
  return out.join(" · ");
}

export function formatMobileByteSize(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
