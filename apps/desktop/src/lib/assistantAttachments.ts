import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  ASSISTANT_MEDIA_PREFIX,
  type AssistantImageUploadInput,
  type AssistantItemAttachment,
} from "@herdr-pocket/protocol";
import { dropKindOf, mediaTypeFor, sniffRasterImageMime, type StagedAttachment } from "./dropPreview";
import type { WorkspaceDragItem } from "./fileDrag";

export type AssistantAttachmentKind = "image" | "text-file" | "file" | "dir" | "snippet";

export interface AssistantAttachment {
  id: string;
  kind: AssistantAttachmentKind;
  name: string;
  size?: number;
  mime?: string;
  /** Local filesystem path (from Tauri OS drag-drop or workspace sidebar drag). */
  path?: string;
  /** Optional relative path within a workspace. */
  relPath?: string;
  /** Bounded inline text excerpt for readable text/code files or dropped text snippets. */
  excerpt?: string;
  /** True when the text file exceeded the inline preview limit and was cleanly truncated. */
  truncated?: boolean;
  /** Browser object URL or data URI for image thumbnail previews (blob URLs revoked on removal/clear). */
  previewUrl?: string;
  /** Validated multimodal image upload payload ready for Relay assistant message submission. */
  uploadImage?: AssistantImageUploadInput;
  /** Natural image dimensions when known. */
  width?: number;
  height?: number;
  /** Underlying browser File when staged via picker, paste, or drop (enables DropRail lightbox preview). */
  file?: File;
  /** Deduplication signature across repeated drags/pastes. */
  sig?: string;
}

/** Total attachments (images + files + snippets) allowed in a single assistant composer draft. */
export const ASSISTANT_MAX_ATTACHMENTS = 8;
/** Maximum multimodal images accepted per assistant message (sourced from protocol contract). */
export const ASSISTANT_MAX_IMAGE_ATTACHMENTS = ASSISTANT_ATTACHMENT_LIMITS.maxImages;
/** Maximum decoded bytes for a single uploaded image (sourced from protocol contract). */
export const ASSISTANT_MAX_IMAGE_BYTES = ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes;
/** Maximum total decoded bytes for all uploaded images in one message (sourced from protocol contract). */
export const ASSISTANT_MAX_TOTAL_IMAGE_BYTES = ASSISTANT_ATTACHMENT_LIMITS.maxTotalBytes;
/** Keep raster PNG/JPEG/WebP/GIF lossless up to 1.5 MiB before Canvas JPEG downscaling (matches ChatUI `dropPreview.ts`). */
export const ASSISTANT_IMAGE_LOSSLESS_MAX_BYTES = Math.floor(1.5 * 1024 * 1024);
/** Longest side when downscaling oversized or exotic images to JPEG (matches Mobile `IMAGE_MAX_SIDE`). */
export const ASSISTANT_IMAGE_MAX_SIDE_PX = 1600;
/** JPEG encode quality when compressing oversized images (matches ChatUI `dropPreview.ts`). */
export const ASSISTANT_IMAGE_JPEG_QUALITY = 0.84;
/** Bounded LRU capacity for authenticated Relay attachment blob URLs. */
export const ASSISTANT_ATTACHMENT_BLOB_CACHE_MAX = 64;
/** Inline preview budget for attached text/code files. */
export const ASSISTANT_TEXT_PREVIEW_MAX_BYTES = 16_384;
/** Inline character budget for dropped text snippets. */
export const ASSISTANT_SNIPPET_MAX_CHARS = 4_000;

const ASSISTANT_TEXT_EXT_RE =
  /\.(?:txt|md|markdown|json|jsonc|ya?ml|toml|ini|env|conf|cfg|log|csv|tsv|xml|html?|css|scss|less|svg|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|rs|go|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|ps1|sql|graphql|gql|dockerfile|makefile|gradle|properties|vue|svelte|astro|lua|r|dart|ex|exs|erl|clj|scala|zig|nim|prisma|proto)$/i;
const ASSISTANT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|ico|heic|heif)$/i;
const ALLOWED_UPLOAD_IMAGE_MIME_SET = new Set<string>(ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes);
const RASTER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};
const MAX_SANE_IMAGE_DIMENSION_PX = 65_536;

function makeAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function approxBase64DecodedBytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function alignImageExt(name: string, ext: string): string {
  const clean = sanitizeUploadFilename(name, `image.${ext}`);
  if (/\.[^./\\]+$/.test(clean)) return clean.replace(/\.[^./\\]+$/, `.${ext}`);
  return `${clean}.${ext}`;
}

/** Strips directory segments & unsafe control characters so uploaded filenames always satisfy Relay's traversal guard. */
export function sanitizeUploadFilename(rawName: string, fallback = "image.png"): string {
  const base = rawName.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/\.\.+/g, ".").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const safe = cleaned.replace(/^\.+/, "").slice(0, ASSISTANT_ATTACHMENT_LIMITS.maxNameChars);
  return safe || fallback;
}

/** Pure-JS PNG / GIF / WebP / JPEG dimension sniffer (works identically in browser & Node tests). */
export function sniffAssistantImageDimensions(
  bytes: Uint8Array,
  mime: string,
): { width: number; height: number } | null {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (mime === "image/png" && bytes.length >= 24) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0 && width <= MAX_SANE_IMAGE_DIMENSION_PX && height <= MAX_SANE_IMAGE_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      const width = view.getUint16(6, true);
      const height = view.getUint16(8, true);
      if (width > 0 && height > 0 && width <= MAX_SANE_IMAGE_DIMENSION_PX && height <= MAX_SANE_IMAGE_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
      if (chunk === "VP8X") {
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        const width = view.getUint16(26, true) & 0x3fff;
        const height = view.getUint16(28, true) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8L" && bytes[20] === 0x2f) {
        const bits = view.getUint32(21, true);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      return null;
    }
    if (mime === "image/jpeg" && bytes.length >= 10) {
      let offset = 2;
      while (offset + 4 < bytes.length) {
        if (bytes[offset] !== 0xff) break;
        while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
        if (offset >= bytes.length) break;
        const marker = bytes[offset]!;
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > bytes.length) break;
        const segLen = view.getUint16(offset, false);
        if (segLen < 2 || offset + segLen > bytes.length) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segLen >= 7) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          if (width > 0 && height > 0 && width <= MAX_SANE_IMAGE_DIMENSION_PX && height <= MAX_SANE_IMAGE_DIMENSION_PX) {
            return { width, height };
          }
          return null;
        }
        offset += segLen;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function transcodeImageFileToJpeg(
  file: File,
  maxSide = ASSISTANT_IMAGE_MAX_SIDE_PX,
): Promise<{ uploadImage: AssistantImageUploadInput; size: number; width: number; height: number }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取图片「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`无法解析图片「${file.name}」`));
    el.src = dataUrl;
  });
  const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
  const width = Math.max(1, Math.round((img.width || 1) * scale));
  const height = Math.max(1, Math.round((img.height || 1) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error(`无法压缩图片「${file.name}」`);
  ctx.drawImage(img, 0, 0, width, height);
  const jpegUrl = canvas.toDataURL("image/jpeg", ASSISTANT_IMAGE_JPEG_QUALITY);
  const data = jpegUrl.split(",")[1] ?? "";
  if (!data) throw new Error(`压缩图片「${file.name}」失败`);
  const safeName = alignImageExt(file.name || "image.jpg", "jpg");
  const size = approxBase64DecodedBytes(data);
  return {
    uploadImage: { name: safeName, mime: "image/jpeg", data, width, height },
    size,
    width,
    height,
  };
}

export function isReadableTextFile(name: string, mime?: string): boolean {
  if (mime) {
    if (mime.startsWith("text/")) return true;
    if (/^application\/(?:json|xml|javascript|typescript|x-yaml|yaml|toml|sql|x-sh)/i.test(mime)) return true;
  }
  return ASSISTANT_TEXT_EXT_RE.test(name);
}

export function isImageFile(name: string, mime?: string): boolean {
  const cleanMime = (mime || "").split(";")[0]!.trim().toLowerCase();
  if (cleanMime === "image/svg+xml" || /\.svgz?$/i.test(name)) return false;
  if (cleanMime && cleanMime.startsWith("image/")) return true;
  return ASSISTANT_IMAGE_EXT_RE.test(name);
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Prepares a browser `File` into an `AssistantAttachment`.
 * Raster images are verified by magic bytes, compressed to JPEG when exceeding 1.5 MiB
 * or using exotic formats (AVIF/HEIC/BMP), and encoded into real `uploadImage` payloads
 * for Relay multimodal assistant message submission.
 */
export async function createAttachmentFromBrowserFile(file: File): Promise<AssistantAttachment> {
  const name = file.name || "未命名文件";
  const declaredMime = mediaTypeFor(name, file.type) || undefined;
  const size = typeof file.size === "number" ? file.size : undefined;

  if (isImageFile(name, declaredMime)) {
    const previewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const sniffedMime = sniffRasterImageMime(buf);
      let uploadImage: AssistantImageUploadInput | undefined;
      let width: number | undefined;
      let height: number | undefined;
      let finalSize = buf.byteLength;

      if (
        sniffedMime &&
        ALLOWED_UPLOAD_IMAGE_MIME_SET.has(sniffedMime) &&
        buf.byteLength <= ASSISTANT_IMAGE_LOSSLESS_MAX_BYTES
      ) {
        const dims = sniffAssistantImageDimensions(buf, sniffedMime);
        width = dims?.width;
        height = dims?.height;
        const ext = RASTER_EXT_BY_MIME[sniffedMime] ?? "png";
        const alignedName =
          declaredMime && declaredMime !== sniffedMime ? alignImageExt(name, ext) : sanitizeUploadFilename(name, `image.${ext}`);
        uploadImage = {
          name: alignedName,
          mime: sniffedMime,
          data: bytesToBase64(buf),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        };
      } else if (typeof document !== "undefined" && typeof FileReader !== "undefined") {
        const transcoded = await transcodeImageFileToJpeg(file);
        uploadImage = transcoded.uploadImage;
        finalSize = transcoded.size;
        width = transcoded.width;
        height = transcoded.height;
      } else if (sniffedMime && ALLOWED_UPLOAD_IMAGE_MIME_SET.has(sniffedMime) && buf.byteLength <= ASSISTANT_MAX_IMAGE_BYTES) {
        const dims = sniffAssistantImageDimensions(buf, sniffedMime);
        width = dims?.width;
        height = dims?.height;
        const ext = RASTER_EXT_BY_MIME[sniffedMime] ?? "png";
        uploadImage = {
          name: alignImageExt(name, ext),
          mime: sniffedMime,
          data: bytesToBase64(buf),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        };
      }

      return {
        id: makeAttachmentId("img"),
        kind: "image",
        name: uploadImage?.name ?? name,
        size: finalSize,
        mime: uploadImage?.mime ?? declaredMime,
        previewUrl,
        ...(uploadImage ? { uploadImage } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        file,
        sig: `${name}\0${file.size}\0${file.lastModified}`,
      };
    } catch {
      return {
        id: makeAttachmentId("img"),
        kind: "image",
        name,
        size,
        mime: declaredMime,
        previewUrl,
        file,
        sig: `${name}\0${file.size}\0${file.lastModified}`,
      };
    }
  }

  if (isReadableTextFile(name, declaredMime)) {
    try {
      const slice = file.slice(0, ASSISTANT_TEXT_PREVIEW_MAX_BYTES);
      const rawText = await slice.text();
      const truncated = file.size > ASSISTANT_TEXT_PREVIEW_MAX_BYTES;
      return {
        id: makeAttachmentId("txt"),
        kind: "text-file",
        name,
        size,
        mime: declaredMime,
        excerpt: rawText,
        truncated,
        file,
        sig: `${name}\0${file.size}\0${file.lastModified}`,
      };
    } catch {
      // Fall through to plain file metadata if reading fails.
    }
  }

  return {
    id: makeAttachmentId("file"),
    kind: "file",
    name,
    size,
    mime: declaredMime,
    file,
    sig: `${name}\0${file.size}\0${file.lastModified}`,
  };
}

/**
 * Validates, compresses, and enforces image count / per-image byte / total byte limits
 * across a batch of browser files before adding them to the Assistant composer's `DropRail`.
 */
export async function prepareAssistantBrowserFiles(
  existing: readonly AssistantAttachment[],
  incoming: readonly File[],
): Promise<{ added: AssistantAttachment[]; notice?: string }> {
  const added: AssistantAttachment[] = [];
  let notice: string | undefined;
  let imageCount = existing.filter((a) => a.kind === "image" && Boolean(a.uploadImage)).length;
  let totalImageBytes = existing.reduce(
    (sum, a) => sum + (a.uploadImage ? approxBase64DecodedBytes(a.uploadImage.data) : 0),
    0,
  );
  const maxFileMb = Math.round(ASSISTANT_MAX_IMAGE_BYTES / (1024 * 1024));
  const maxTotalMb = Math.round(ASSISTANT_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024));

  for (const file of incoming) {
    if (existing.length + added.length >= ASSISTANT_MAX_ATTACHMENTS) {
      notice = `单次最多附带 ${ASSISTANT_MAX_ATTACHMENTS} 个项目`;
      break;
    }
    if (file.size === 0) {
      notice = `已跳过空文件「${file.name || "未命名"}」`;
      continue;
    }
    const att = await createAttachmentFromBrowserFile(file);
    if (att.kind === "image") {
      if (!att.uploadImage) {
        revokeAttachmentPreviews([att]);
        notice = `「${att.name}」不是有效的 PNG/JPEG/WebP/GIF 图片，已跳过`;
        continue;
      }
      const encodedBytes = approxBase64DecodedBytes(att.uploadImage.data);
      if (imageCount >= ASSISTANT_MAX_IMAGE_ATTACHMENTS) {
        revokeAttachmentPreviews([att]);
        notice = `单条消息最多发送 ${ASSISTANT_MAX_IMAGE_ATTACHMENTS} 张图片`;
        continue;
      }
      if (encodedBytes > ASSISTANT_MAX_IMAGE_BYTES) {
        revokeAttachmentPreviews([att]);
        notice = `「${att.name}」压缩后仍超过 ${maxFileMb} MB 上限`;
        continue;
      }
      if (totalImageBytes + encodedBytes > ASSISTANT_MAX_TOTAL_IMAGE_BYTES) {
        revokeAttachmentPreviews([att]);
        notice = `单条消息图片总大小不能超过 ${maxTotalMb} MB`;
        continue;
      }
      imageCount += 1;
      totalImageBytes += encodedBytes;
    }
    added.push(att);
  }

  return { added, notice };
}

export function createAttachmentFromWorkspaceDrag(item: WorkspaceDragItem): AssistantAttachment {
  const path = item.absPath || item.relPath;
  const isImg = item.kind === "file" && isImageFile(item.name);
  return {
    id: makeAttachmentId("ws"),
    kind: item.kind === "dir" ? "dir" : isImg ? "image" : "file",
    name: item.name,
    path,
    relPath: item.relPath,
  };
}

export function createAttachmentFromOsPath(rawPath: string, isDir = false): AssistantAttachment {
  const clean = rawPath.trim();
  const normalized = clean.replace(/[\\/]+$/, "");
  const name = normalized.split(/[\\/]/).pop() || clean;
  return {
    id: makeAttachmentId("os"),
    kind: isDir ? "dir" : isImageFile(name) ? "image" : "file",
    name,
    path: clean,
  };
}

export function createAttachmentFromDroppedText(rawText: string): AssistantAttachment | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const isUrl = /^https?:\/\/\S+$/i.test(trimmed);
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const name = isUrl
    ? firstLine.replace(/^https?:\/\//i, "").slice(0, 42)
    : firstLine.slice(0, 32) || "文本片段";
  return {
    id: makeAttachmentId("snip"),
    kind: "snippet",
    name,
    excerpt: trimmed.slice(0, ASSISTANT_SNIPPET_MAX_CHARS),
    truncated: trimmed.length > ASSISTANT_SNIPPET_MAX_CHARS,
  };
}

export function revokeAttachmentPreviews(items: readonly AssistantAttachment[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const item of items) {
    if (item.previewUrl?.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // ignore
      }
    }
  }
}

/** Converts staged `AssistantAttachment[]` to ChatUI `DropRail`'s `StagedAttachment[]` model. */
export function toDropRailStagedAttachments(items: readonly AssistantAttachment[]): StagedAttachment[] {
  return items.map((att) => {
    const mime = att.mime || mediaTypeFor(att.name) || (att.kind === "dir" ? "inode/directory" : "application/octet-stream");
    const kind =
      att.kind === "image"
        ? "image"
        : att.kind === "dir"
          ? "file"
          : att.kind === "text-file" || att.kind === "snippet"
            ? "text"
            : dropKindOf(att.name, mime);
    return {
      id: att.id,
      sig: att.sig || att.id,
      name: att.name,
      mime,
      size: att.size ?? 0,
      kind,
      ...(att.file ? { file: att.file } : {}),
      ...(att.path ? { hostRef: att.path } : {}),
      ...(att.kind === "dir" ? { isDir: true } : {}),
      ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
    };
  });
}

export interface AssistantMultimodalSubmission {
  /** Clean text body (user input + non-image text excerpts/paths only; empty when sending pure images). */
  text: string;
  /** Validated base64 raster images sent with the assistant message. */
  images: AssistantImageUploadInput[];
  /** Optimistic bubble attachments with data-URI previews that survive composer blob URL revocation. */
  previewAttachments: AssistantItemAttachment[];
}

/**
 * Primary multimodal submission builder for Personal Assistant (`AssistantView`):
 * - Real images travel as structured `images` payloads (never degraded to fake text lines).
 * - Non-image files/paths/snippets format cleanly in `text`.
 * - Pure-image messages (no typed text) produce `text === ""` with `images.length >= 1`.
 */
export function buildAssistantMultimodalSubmission(
  userText: string,
  attachments: readonly AssistantAttachment[],
): AssistantMultimodalSubmission {
  const clean = userText.trim();
  const images: AssistantImageUploadInput[] = [];
  const previewAttachments: AssistantItemAttachment[] = [];
  const textAttachments: AssistantAttachment[] = [];

  for (const att of attachments) {
    if (att.kind === "image" && att.uploadImage) {
      if (images.length < ASSISTANT_MAX_IMAGE_ATTACHMENTS) {
        images.push(att.uploadImage);
        const size = att.size ?? approxBase64DecodedBytes(att.uploadImage.data);
        previewAttachments.push({
          id: att.id,
          kind: "image",
          name: att.uploadImage.name,
          mime: att.uploadImage.mime,
          size,
          ...(att.width !== undefined ? { width: att.width } : {}),
          ...(att.height !== undefined ? { height: att.height } : {}),
          previewUrl: `data:${att.uploadImage.mime};base64,${att.uploadImage.data}`,
        });
      }
      continue;
    }
    textAttachments.push(att);
  }

  const blocks: string[] = [];
  if (clean) blocks.push(clean);

  const refs: string[] = [];
  for (const att of textAttachments) {
    const sizeLabel = formatAttachmentSize(att.size);
    const meta = [
      att.kind === "dir" ? "文件夹" : att.kind === "image" ? "图片" : att.kind === "snippet" ? "片段" : "文件",
      sizeLabel,
    ]
      .filter(Boolean)
      .join(" · ");
    if (att.excerpt !== undefined) {
      const header = att.path ? `[${att.name} (${meta}) · ${att.path}]` : `[${att.name} (${meta})]`;
      const suffix = att.truncated ? "\n…（内容较长，已截断前 16 KB）" : "";
      blocks.push(`${header}\n\`\`\`\n${att.excerpt}${suffix}\n\`\`\``);
    } else if (att.path) {
      refs.push(`- ${att.name}（${meta}）：\`${att.path}\``);
    } else {
      refs.push(`- ${att.name}（${meta}）`);
    }
  }
  if (refs.length > 0) {
    blocks.push(`附带内容：\n${refs.join("\n")}`);
  }

  return {
    text: blocks.join("\n\n"),
    images,
    previewAttachments,
  };
}

/**
 * Legacy helper retained for backward compatibility with pure text-only callers.
 * Returns true when an attachment carries neither readable text, a local OS path, nor uploadable image bytes.
 */
export function isReferenceOnlyAttachment(att: AssistantAttachment): boolean {
  return att.excerpt === undefined && !att.path && !att.uploadImage;
}

/**
 * Legacy text-only formatter retained for backward compatibility when callers pass pathless,
 * non-uploadable attachment stubs without going through the multimodal upload pipeline.
 */
export function buildAssistantMessageWithAttachments(
  userText: string,
  attachments: readonly AssistantAttachment[],
): string {
  const clean = userText.trim();
  if (attachments.length === 0) return clean;

  const blocks: string[] = [];
  if (clean) blocks.push(clean);

  const refs: string[] = [];
  for (const att of attachments) {
    const sizeLabel = formatAttachmentSize(att.size);
    const meta = [
      att.kind === "dir" ? "文件夹" : att.kind === "image" ? "图片" : att.kind === "snippet" ? "片段" : "文件",
      sizeLabel,
    ]
      .filter(Boolean)
      .join(" · ");

    if (att.excerpt !== undefined) {
      const header = att.path
        ? `[${att.name} (${meta}) · ${att.path}]`
        : `[${att.name} (${meta})]`;
      const suffix = att.truncated ? "\n…（内容较长，已截断前 16 KB）" : "";
      blocks.push(`${header}\n\`\`\`\n${att.excerpt}${suffix}\n\`\`\``);
    } else if (att.path) {
      refs.push(`- ${att.name}（${meta}）：\`${att.path}\``);
    } else if (att.kind === "image" && !att.uploadImage) {
      refs.push(`- ${att.name}（${meta} · 仅本地预览/文件名参考，当前文本通道未上传图片像素）`);
    } else if (att.kind !== "image") {
      refs.push(`- ${att.name}（${meta} · 仅文件名参考，当前文本通道未上传二进制内容）`);
    }
  }

  if (refs.length > 0) {
    blocks.push(`附带内容：\n${refs.join("\n")}`);
  }

  return blocks.join("\n\n");
}

// ---------------------------------------------------------------------------
// Authenticated Relay attachment fetcher & bounded LRU blob-URL cache
// ---------------------------------------------------------------------------

const attachmentBlobCache = new Map<string, string>();
const attachmentInFlight = new Map<string, Promise<string | null>>();

function attachmentCacheKey(server: string, url: string): string {
  return `${server.replace(/\/+$/, "")}\0${url}`;
}

/**
 * Resolves an attachment URL against the active Relay server origin and enforces strict same-origin
 * plus attachment-path containment so viewer Bearer tokens are NEVER dispatched cross-origin.
 */
export function resolveSameOriginAttachmentUrl(attUrl: string, server: string): string | null {
  const trimmedUrl = attUrl.trim();
  const trimmedServer = server.trim();
  if (!trimmedUrl || !trimmedServer) return null;
  let baseUrl: URL;
  try {
    baseUrl = new URL(trimmedServer.replace(/\/+$/, ""));
  } catch {
    return null;
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") return null;
  const base = trimmedServer.replace(/\/+$/, "");
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const rawTarget =
    trimmedUrl.startsWith("http://") || trimmedUrl.startsWith("https://") || trimmedUrl.startsWith("//")
      ? trimmedUrl
      : `${base}${trimmedUrl.startsWith("/") ? trimmedUrl : `/${trimmedUrl}`}`;
  let resolved: URL;
  try {
    resolved = new URL(rawTarget, `${base}/`);
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (resolved.origin !== baseUrl.origin) return null;
  const expectedSubpathPrefix = `${basePath}${ASSISTANT_ATTACHMENTS_PREFIX}/`;
  const expectedRootPrefix = `${ASSISTANT_ATTACHMENTS_PREFIX}/`;
  const expectedMediaSubpathPrefix = `${basePath}${ASSISTANT_MEDIA_PREFIX}/`;
  const expectedMediaRootPrefix = `${ASSISTANT_MEDIA_PREFIX}/`;
  if (
    !resolved.pathname.startsWith(expectedSubpathPrefix) &&
    !resolved.pathname.startsWith(expectedRootPrefix) &&
    !resolved.pathname.startsWith(expectedMediaSubpathPrefix) &&
    !resolved.pathname.startsWith(expectedMediaRootPrefix)
  ) {
    return null;
  }
  return resolved.toString();
}

export function getCachedAssistantAttachmentUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
): string | null {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const key = attachmentCacheKey(server, att.url);
  const hit = attachmentBlobCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency.
  attachmentBlobCache.delete(key);
  attachmentBlobCache.set(key, hit);
  return hit;
}

export function evictAssistantAttachmentBlobUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
): void {
  if (!att.url || !server) return;
  const key = attachmentCacheKey(server, att.url);
  const existing = attachmentBlobCache.get(key);
  attachmentBlobCache.delete(key);
  attachmentInFlight.delete(key);
  if (existing?.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(existing);
    } catch {
      // ignore
    }
  }
}

export async function loadAssistantAttachmentBlobUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token: string | null | undefined,
): Promise<string | null> {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const fullUrl = resolveSameOriginAttachmentUrl(att.url, server);
  if (!fullUrl) return null;
  const key = attachmentCacheKey(server, att.url);
  const cached = getCachedAssistantAttachmentUrl(att, server);
  if (cached) return cached;

  const pending = attachmentInFlight.get(key);
  if (pending) return pending;

  const req = (async (): Promise<string | null> => {
    try {
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(fullUrl, { headers });
      if (!res.ok) return null;
      const contentType = (res.headers.get("content-type") || "").split(";")[0]!.trim().toLowerCase();
      const isMediaAssetUrl = fullUrl.includes(`${ASSISTANT_MEDIA_PREFIX}/`);
      const allowedMediaMime =
        ALLOWED_UPLOAD_IMAGE_MIME_SET.has(contentType) ||
        (isMediaAssetUrl &&
          (contentType === "image/svg+xml" ||
            contentType === "video/mp4" ||
            contentType === "video/webm" ||
            contentType.startsWith("audio/")));
      if (!allowedMediaMime) return null;
      // Security isolation (P0-2): NEVER mount `image/svg+xml` as a same-origin `blob:` URL
      // (which can be opened as a top-level SVG document). Encode as a base64 data URI instead
      // so `<img src="data:image/svg+xml;base64,...">` renders with zero script/DOM access.
      if (contentType === "image/svg+xml") {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength === 0) return null;
        const dataUri = `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
        attachmentBlobCache.set(key, dataUri);
        while (attachmentBlobCache.size > ASSISTANT_ATTACHMENT_BLOB_CACHE_MAX) {
          const oldestKey = attachmentBlobCache.keys().next().value;
          if (!oldestKey) break;
          const oldestUrl = attachmentBlobCache.get(oldestKey);
          attachmentBlobCache.delete(oldestKey);
          if (oldestUrl?.startsWith("blob:")) {
            try {
              URL.revokeObjectURL(oldestUrl);
            } catch {
              // ignore
            }
          }
        }
        return dataUri;
      }
      const blob = await res.blob();
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
      const objectUrl = URL.createObjectURL(blob);
      attachmentBlobCache.set(key, objectUrl);
      while (attachmentBlobCache.size > ASSISTANT_ATTACHMENT_BLOB_CACHE_MAX) {
        const oldestKey = attachmentBlobCache.keys().next().value;
        if (!oldestKey) break;
        const oldestUrl = attachmentBlobCache.get(oldestKey);
        attachmentBlobCache.delete(oldestKey);
        if (oldestUrl?.startsWith("blob:")) {
          try {
            URL.revokeObjectURL(oldestUrl);
          } catch {
            // ignore
          }
        }
      }
      return objectUrl;
    } catch {
      return null;
    } finally {
      attachmentInFlight.delete(key);
    }
  })();

  attachmentInFlight.set(key, req);
  return req;
}

export function clearAssistantAttachmentBlobCache(): void {
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    for (const url of attachmentBlobCache.values()) {
      if (url.startsWith("blob:")) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    }
  }
  attachmentBlobCache.clear();
  attachmentInFlight.clear();
}
