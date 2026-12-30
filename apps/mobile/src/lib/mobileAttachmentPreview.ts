/**
 * Pure, zero-network local staged-attachment preview & composer viewport budget engine
 * for Mobile ChatUI (Hermes + Node.js).
 *
 * Guarantees:
 * - Strictly local read-only text preview (bounded to <= 64 KiB decoded bytes, <= 512 KiB
 *   source file size, <= 8,000 rendered chars / 240 lines; rejects remote `http(s)://` URIs
 *   and binary bytes; NEVER uploads or triggers sending).
 * - Dynamic composer + attachment height budgeting when the soft keyboard is open so
 *   multi-line drafts + staged files never crush the conversation viewport into a blank strip.
 */
import type { Attachment } from "./attach";
import { decodeBase64ToBytes, formatMobileByteSize } from "./filePreview";

/** Maximum byte budget read/decoded for local text preview (64 KiB). */
export const MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES = 64 * 1024;
/** Maximum total file size eligible for local text preview (512 KiB). */
export const MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_FILE_BYTES = 512 * 1024;
/** Maximum rendered characters inside the inline modal scroll view. */
export const MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_CHARS = 8_000;
/** Maximum rendered lines inside the inline modal scroll view. */
export const MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_LINES = 240;

const TEXT_PREVIEW_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "text", "log",
  "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties",
  "csv", "tsv", "xml", "html", "htm", "css", "scss", "less", "svg",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "py", "rb", "php", "go", "rs", "java", "kt", "kts", "swift", "scala",
  "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "m", "mm",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "sql", "graphql", "gql", "proto", "dockerfile", "makefile", "gitignore", "diff", "patch",
]);

const MONOSPACE_EXTS = new Set([
  "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties",
  "csv", "tsv", "xml", "html", "htm", "css", "scss", "less", "log",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "py", "rb", "php", "go", "rs", "java", "kt", "kts", "swift", "scala",
  "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "m", "mm",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "sql", "graphql", "gql", "proto", "dockerfile", "makefile", "gitignore", "diff", "patch",
]);

const BINARY_BLOCKLIST_EXTS = new Set([
  "pdf", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp", "ico", "tif", "tiff",
  "mp4", "mov", "webm", "mkv", "avi", "m4v", "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "apk", "ipa", "dmg", "pkg", "exe", "msi", "dll", "so", "dylib", "wasm",
  "sqlite", "sqlite3", "db", "bin", "dat", "class", "jar", "ttf", "otf", "woff", "woff2",
]);

const TEXT_PREVIEW_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "application/x-shellscript",
  "application/csv",
]);

export type MobileAttachmentPreviewResult =
  | {
      kind: "text";
      text: string;
      truncated: boolean;
      shownBytes: number;
      totalBytes: number;
      lineCount: number;
      monospace: boolean;
      sourceLabel: string;
    }
  | {
      kind: "unsupported";
      reason: "binary" | "too_large" | "unreadable" | "empty";
      title: string;
      detail: string;
    };

export type LocalFileChunkReader = (uri: string, offset: number, length: number) => Promise<string>;

function extractExt(name: string): string {
  const base = (name || "").replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
  if (!base) return "";
  const lower = base.toLowerCase();
  if (lower === "dockerfile" || lower === "makefile" || lower === ".gitignore") {
    return lower.replace(/^\./, "");
  }
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function cleanMimeType(mime?: string): string {
  return (mime || "").split(";")[0]!.trim().toLowerCase();
}

/** True when filename or MIME indicates a safe UTF-8 text/code/config document. */
export function isPreviewableTextAttachment(att: Pick<Attachment, "name" | "mime">): boolean {
  const ext = extractExt(att.name);
  if (ext && BINARY_BLOCKLIST_EXTS.has(ext)) return false;
  const mime = cleanMimeType(att.mime);
  if (
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime === "application/pdf" ||
    mime.includes("zip") ||
    mime.includes("compressed")
  ) {
    return false;
  }
  if (ext && TEXT_PREVIEW_EXTS.has(ext)) return true;
  if (mime.startsWith("text/")) return true;
  if (TEXT_PREVIEW_MIMES.has(mime)) return true;
  return false;
}

/** Sniffs up to 4 KiB to reject NUL-containing or binary-control payloads disguised as text. */
export function looksLikeBinaryBytes(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, 4096);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / len > 0.12;
}

function decodeUtf8Safe(bytes: Uint8Array): string {
  if (typeof TextDecoder === "function") {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      // fall through to manual UTF-8 decoder
    }
  }
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp >= 0x10000 && cp <= 0x10ffff) {
        const sub = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (sub >> 10), 0xdc00 + (sub & 0x3ff));
      } else {
        out += "\uFFFD";
      }
    } else {
      out += "\uFFFD";
    }
  }
  return out;
}

function decodeBase64Slice(b64: string, maxBytes: number): { bytes: Uint8Array; truncatedByBytes: boolean } {
  const clean = b64.replace(/\s+/g, "");
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  const truncatedByBytes = clean.length > maxChars;
  const slice = truncatedByBytes ? clean.slice(0, maxChars) : clean;
  return { bytes: decodeBase64ToBytes(slice), truncatedByBytes };
}

function buildTextResultFromBytes(
  att: Pick<Attachment, "name" | "mime" | "bytes">,
  bytes: Uint8Array,
  truncatedByRead: boolean,
): MobileAttachmentPreviewResult {
  if (bytes.length === 0) {
    return {
      kind: "unsupported",
      reason: "empty",
      title: "文件内容为空",
      detail: "当前文件没有可展示的文本内容，可点击移除附件。",
    };
  }
  if (looksLikeBinaryBytes(bytes)) {
    return {
      kind: "unsupported",
      reason: "binary",
      title: "该文件类型暂不支持正文预览",
      detail: "检测到二进制内容，仅核对文件名与大小后发送即可，不会提前上传。",
    };
  }
  let text = decodeUtf8Safe(bytes).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let truncated = truncatedByRead || att.bytes > bytes.length;
  const rawLines = text.split("\n");
  if (rawLines.length > MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_LINES) {
    text = rawLines.slice(0, MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_LINES).join("\n");
    truncated = true;
  }
  if (text.length > MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_CHARS) {
    text = text.slice(0, MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_CHARS);
    truncated = true;
  }
  const ext = extractExt(att.name);
  const lineCount = text.length > 0 ? text.split("\n").length : 0;
  return {
    kind: "text",
    text,
    truncated,
    shownBytes: bytes.length,
    totalBytes: Math.max(att.bytes, bytes.length),
    lineCount,
    monospace: MONOSPACE_EXTS.has(ext),
    sourceLabel: "本地只读预览 · 未上传",
  };
}

function isLocalReadableUri(uri?: string): boolean {
  if (!uri || typeof uri !== "string") return false;
  const trimmed = uri.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  return trimmed.startsWith("file://") || trimmed.startsWith("content://") || trimmed.startsWith("/");
}

/**
 * Synchronously resolves preview when eligible inline Base64 `data` is already present
 * (e.g. small `.md` / `.txt` / `.json` attachments), or immediately classifies unsupported
 * binary / oversized attachments without awaiting I/O.
 * Returns `null` only when an eligible local URI-backed text file needs async local reading.
 */
export function resolveMobileAttachmentPreviewSync(
  att: Pick<Attachment, "name" | "mime" | "bytes" | "data" | "uri">,
): MobileAttachmentPreviewResult | null {
  if (!isPreviewableTextAttachment(att)) {
    return {
      kind: "unsupported",
      reason: "binary",
      title: "该文件类型暂不支持正文预览",
      detail: "当前为非文本格式，核对文件名与大小后即可发送，不会提前上传。",
    };
  }
  if (att.bytes > MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_FILE_BYTES) {
    return {
      kind: "unsupported",
      reason: "too_large",
      title: "该文件体积较大，暂不支持正文预览",
      detail: `文件大小 ${formatMobileByteSize(att.bytes) || `${att.bytes} B`} 超过本地预览上限（512 KB），发送时将按原文件完整传输。`,
    };
  }
  if (typeof att.data === "string" && att.data.trim().length > 0) {
    try {
      const { bytes, truncatedByBytes } = decodeBase64Slice(att.data, MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES);
      return buildTextResultFromBytes(att, bytes, truncatedByBytes);
    } catch {
      return {
        kind: "unsupported",
        reason: "unreadable",
        title: "本机暂无法读取该文件正文",
        detail: "本地缓存数据解码失败，但不影响移除或重新选择附件。",
      };
    }
  }
  if (isLocalReadableUri(att.uri)) {
    return null;
  }
  return {
    kind: "unsupported",
    reason: "unreadable",
    title: "本机暂无法读取该文件正文",
    detail: "该附件当前仅保留元数据，未能读取本地文本内容。",
  };
}

/**
 * Loads local-only text preview for a staged attachment (inline `data` or local `uri`
 * via `readLocalChunk`, strictly capped at 64 KiB, zero network requests).
 */
export async function loadMobileAttachmentPreview(
  att: Pick<Attachment, "name" | "mime" | "bytes" | "data" | "uri">,
  readLocalChunk?: LocalFileChunkReader,
): Promise<MobileAttachmentPreviewResult> {
  const sync = resolveMobileAttachmentPreviewSync(att);
  if (sync !== null) return sync;
  if (!isLocalReadableUri(att.uri) || typeof readLocalChunk !== "function") {
    return {
      kind: "unsupported",
      reason: "unreadable",
      title: "本机暂无法读取该文件正文",
      detail: "当前运行环境不支持本地只读预览该缓存文件。",
    };
  }
  try {
    const readBytes = Math.min(
      MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
      Math.max(1, att.bytes || MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES),
    );
    const b64 = await readLocalChunk(att.uri!, 0, readBytes);
    if (!b64) {
      return {
        kind: "unsupported",
        reason: "unreadable",
        title: "本机暂无法读取该文件正文",
        detail: "未能从本地缓存读出内容，可重新选择或移除该附件。",
      };
    }
    const { bytes, truncatedByBytes } = decodeBase64Slice(b64, MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES);
    return buildTextResultFromBytes(att, bytes, truncatedByBytes || att.bytes > readBytes);
  } catch {
    return {
      kind: "unsupported",
      reason: "unreadable",
      title: "本机暂无法读取该文件正文",
      detail: "读取本地只读缓存时出错，可重新选择或移除该附件。",
    };
  }
}

/* --------------------------------------------------------------------------
 * Dynamic Composer & Attachment Height Budget Under Soft Keyboard
 * -------------------------------------------------------------------------- */

/** Minimum readable conversation height preserved above composer + attachments when keyboard is open. */
export const MOBILE_CHAT_MIN_READABLE_HEIGHT_WITH_KB = 176;
const TOP_CHROME_COMPACT_ESTIMATE_PX = 168;
const COMPOSER_TOOLBAR_AND_CHROME_PX = 62;
const COMPACT_ATTACHMENT_STRIP_HEIGHT_PX = 44;
const FULL_ATTACHMENT_STRIP_HEIGHT_PX = 82;

export interface MobileComposerViewportBudgetInput {
  windowHeight: number;
  keyboardOpen: boolean;
  keyboardHeight: number;
  textScale: number;
  attachmentCount: number;
}

export interface MobileComposerViewportBudget {
  /** Clamped `maxHeight` for the multiline chat input box so drafts scroll cleanly inside. */
  inputMaxHeight: number;
  /** True when the attachment strip should render in compact single-row pill form (keyboard open). */
  compactAttachments: boolean;
  /** Estimated remaining conversation viewport height in dp under the computed caps. */
  estimatedChatHeight: number;
}

/**
 * Pure single-source-of-truth height budget for the Agent Chat composer & staged attachment strip.
 * Keeps 6-line draft comfort when keyboard is closed, and tightens input (3-4 scrollable lines) +
 * attachment strip (44dp compact pill row) when keyboard is open so the conversation never collapses
 * into a blank strip.
 */
export function computeMobileComposerViewportBudget(
  input: MobileComposerViewportBudgetInput,
): MobileComposerViewportBudget {
  const winH = Number.isFinite(input.windowHeight) && input.windowHeight > 0 ? input.windowHeight : 844;
  const kbH = input.keyboardOpen
    ? Math.max(240, Number.isFinite(input.keyboardHeight) && input.keyboardHeight > 0 ? input.keyboardHeight : Math.round(winH * 0.36))
    : 0;
  const scale = Number.isFinite(input.textScale) && input.textScale > 0 ? Math.min(1.6, Math.max(0.85, input.textScale)) : 1;
  const lineH = Math.round(15.5 * scale * 1.4);
  const hasAttachments = input.attachmentCount > 0;
  const fullSixLineMaxH = lineH * 6 + 18;

  if (!input.keyboardOpen) {
    const attachH = hasAttachments ? FULL_ATTACHMENT_STRIP_HEIGHT_PX : 0;
    const est = Math.max(120, winH - TOP_CHROME_COMPACT_ESTIMATE_PX - COMPOSER_TOOLBAR_AND_CHROME_PX - attachH - fullSixLineMaxH);
    return {
      inputMaxHeight: fullSixLineMaxH,
      compactAttachments: false,
      estimatedChatHeight: est,
    };
  }

  const compactAttachments = hasAttachments;
  const attachH = compactAttachments ? COMPACT_ATTACHMENT_STRIP_HEIGHT_PX : 0;
  const targetLines = hasAttachments ? 3 : 4;
  const preferredMaxH = lineH * targetLines + 12;
  const minTwoLineH = Math.max(52, lineH * 2 + 12);
  const roomForInput =
    winH - kbH - TOP_CHROME_COMPACT_ESTIMATE_PX - MOBILE_CHAT_MIN_READABLE_HEIGHT_WITH_KB - COMPOSER_TOOLBAR_AND_CHROME_PX - attachH;
  const inputMaxHeight = Math.max(minTwoLineH, Math.min(preferredMaxH, roomForInput));
  const estimatedChatHeight = Math.max(
    0,
    winH - kbH - TOP_CHROME_COMPACT_ESTIMATE_PX - COMPOSER_TOOLBAR_AND_CHROME_PX - attachH - inputMaxHeight,
  );
  return {
    inputMaxHeight,
    compactAttachments,
    estimatedChatHeight,
  };
}

/** Inverted chat list padding: tighter bottom margin (`paddingTop` on inverted list) while keyboard is open. */
export const MOBILE_CHAT_LIST_CONTENT_STYLE = { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 28 } as const;
export const MOBILE_CHAT_LIST_CONTENT_STYLE_KB = { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16 } as const;

export function resolveMobileChatListContentStyle(keyboardOpen: boolean) {
  return keyboardOpen ? MOBILE_CHAT_LIST_CONTENT_STYLE_KB : MOBILE_CHAT_LIST_CONTENT_STYLE;
}

export function shouldPinInvertedChatOnHeightShrink(input: {
  prevHeight: number;
  nextHeight: number;
  stickToBottom: boolean;
  gestureActive: boolean;
}): boolean {
  return input.prevHeight > 0 && input.nextHeight < input.prevHeight && input.stickToBottom && !input.gestureActive;
}
