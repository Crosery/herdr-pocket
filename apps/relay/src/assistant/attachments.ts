/**
 * Controlled on-disk storage & security validator for Personal Assistant multimodal attachments.
 *
 * Security invariants:
 * - Strict raster MIME allowlist (`image/png`, `image/jpeg`, `image/webp`, `image/gif`).
 * - Real magic-byte header verification rejecting spoofed MIME types, SVG/XML, HTML, scripts,
 *   and executables (`MZ`, `ELF`, shebangs, archives).
 * - Filenames reject path traversal (`..`, `/`, `\`, NUL, drive letters) and dangerous extensions.
 * - Disk files use ONLY opaque randomly generated keys (`att_<32hex>.<safeExt>`) inside a
 *   dedicated directory with containment checks; SQLite stores metadata & relative keys only
 *   (never multi-MB base64 blobs).
 * - Served with `Content-Security-Policy: default-src 'none'; sandbox` and
 *   `X-Content-Type-Options: nosniff`.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  type AssistantAttachmentMime,
  type AssistantItemAttachment,
} from "@herdr-pocket/protocol";
import type { AssistantAttachmentRecord, Store } from "../store.ts";

/** Random byte count for opaque attachment IDs (`att_` + 32 hex chars = 128 bits entropy). */
const ATTACHMENT_ID_RANDOM_BYTES = 16;
/** Owner-only directory permissions for Relay attachment storage. */
const ATTACHMENT_DIR_MODE = 0o700;
/** Owner-only file permissions for stored attachment payloads. */
const ATTACHMENT_FILE_MODE = 0o600;
/** Maximum accepted width/height metadata value (guards malformed/absurd headers). */
const ATTACHMENT_MAX_DIMENSION_PX = 65_536;
/** Strict regex for opaque attachment IDs accepted in `GET /v1/assistant/attachments/:id`. */
export const ASSISTANT_ATTACHMENT_ID_RE = /^att_[a-f0-9]{32}$/;
/** Strict regex for on-disk relative storage keys (prevents any path traversal). */
const ATTACHMENT_STORAGE_KEY_RE = /^att_[a-f0-9]{32}\.(?:png|jpg|webp|gif)$/;
/** Strict base64 payload syntax check (after whitespace normalization). */
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** Data URI prefix extractor (`data:<mime>;base64,<payload>`). */
const DATA_URI_RE = /^data:([^;,]+);base64,([\s\S]+)$/i;
/** Disallowed dangerous extensions even if declared as an image MIME. */
const FORBIDDEN_FILENAME_EXT_RE =
  /\.(?:svgz?|html?|xhtml|xml|js|mjs|cjs|ts|exe|dll|so|dylib|bat|cmd|com|msi|sh|bash|zsh|ps1|php|jsp|asp|aspx|jar|apk)$/i;

/** Mandatory response security headers when serving attachment bytes. */
export const ASSISTANT_ATTACHMENT_SECURITY_HEADERS = {
  csp: "default-src 'none'; sandbox",
  noSniff: "nosniff",
  cacheControl: "private, max-age=86400, immutable",
} as const;

const ALLOWED_MIME_SET = new Set<string>(ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes);

const SAFE_EXT_BY_MIME: Readonly<Record<AssistantAttachmentMime, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export class AssistantAttachmentError extends Error {
  readonly status: number;
  readonly code: "bad_request" | "not_found";

  constructor(status: number, code: "bad_request" | "not_found", message: string) {
    super(message);
    this.name = "AssistantAttachmentError";
    this.status = status;
    this.code = code;
  }
}

/** Sniffs verified raster MIME type from leading magic bytes; returns null for non-raster/spoofed payloads. */
export function sniffVerifiedRasterMime(buf: Uint8Array): AssistantAttachmentMime | null {
  if (buf.length < 4) return null;

  // Explicitly reject scriptable/executable signatures first.
  const headAscii = Buffer.from(buf.subarray(0, Math.min(buf.length, 64)))
    .toString("utf8")
    .trimStart()
    .toLowerCase();
  if (
    headAscii.startsWith("<svg") ||
    headAscii.startsWith("<?xml") ||
    headAscii.startsWith("<!doctype") ||
    headAscii.startsWith("<html") ||
    headAscii.startsWith("<script") ||
    headAscii.startsWith("#!")
  ) {
    return null;
  }
  // Reject PE ("MZ"), ELF (0x7F "ELF"), ZIP/JAR/APK ("PK\x03\x04"), and Mach-O headers.
  if (
    (buf[0] === 0x4d && buf[1] === 0x5a) ||
    (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) ||
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)
  ) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

/** Extracts pixel width/height from PNG, GIF, WebP, or JPEG header bytes when present. */
export function sniffRasterImageDimensions(
  buf: Uint8Array,
  mime: AssistantAttachmentMime,
): { width: number; height: number } | null {
  try {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (mime === "image/png" && buf.length >= 24) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/gif" && buf.length >= 10) {
      const width = view.getUint16(6, true);
      const height = view.getUint16(8, true);
      if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/webp" && buf.length >= 30) {
      const chunk = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
      if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
        const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
        if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
          return { width, height };
        }
      } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = view.getUint16(26, true) & 0x3fff;
        const height = view.getUint16(28, true) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = view.getUint32(21, true);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      return null;
    }
    if (mime === "image/jpeg" && buf.length >= 10) {
      let offset = 2;
      while (offset + 4 < buf.length) {
        if (buf[offset] !== 0xff) break;
        while (offset < buf.length && buf[offset] === 0xff) offset += 1;
        if (offset >= buf.length) break;
        const marker = buf[offset]!;
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > buf.length) break;
        const segmentLen = view.getUint16(offset, false);
        if (segmentLen < 2 || offset + segmentLen > buf.length) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segmentLen >= 7) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
            return { width, height };
          }
          return null;
        }
        offset += segmentLen;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function validateFilename(rawName: unknown, fallbackExt: string): string {
  if (rawName === undefined || rawName === null) return `image.${fallbackExt}`;
  if (typeof rawName !== "string") {
    throw new AssistantAttachmentError(400, "bad_request", "附件文件名无效");
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new AssistantAttachmentError(400, "bad_request", "附件文件名不能为空");
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new AssistantAttachmentError(400, "bad_request", "附件文件名包含非法路径字符");
  }
  if (FORBIDDEN_FILENAME_EXT_RE.test(trimmed)) {
    throw new AssistantAttachmentError(400, "bad_request", "不支持该类型的附件文件");
  }
  return trimmed.slice(0, ASSISTANT_ATTACHMENT_LIMITS.maxNameChars);
}

function sanitizeDimension(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const n = Math.round(raw);
  if (n < 1 || n > ATTACHMENT_MAX_DIMENSION_PX) return undefined;
  return n;
}

interface ValidatedUpload {
  name: string;
  mime: AssistantAttachmentMime;
  bytes: Buffer;
  width?: number;
  height?: number;
}

function validateRawImageInput(raw: unknown): ValidatedUpload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AssistantAttachmentError(400, "bad_request", "图片附件格式无效");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.data !== "string" || !obj.data.trim()) {
    throw new AssistantAttachmentError(400, "bad_request", "图片内容不能为空");
  }

  let rawData = obj.data.trim();
  let declaredMime =
    typeof obj.mime === "string"
      ? obj.mime.split(";")[0]!.trim().toLowerCase()
      : typeof obj.mimeType === "string"
        ? obj.mimeType.split(";")[0]!.trim().toLowerCase()
        : "";

  const dataUriMatch = DATA_URI_RE.exec(rawData);
  if (dataUriMatch) {
    const uriMime = dataUriMatch[1]!.split(";")[0]!.trim().toLowerCase();
    if (!ALLOWED_MIME_SET.has(uriMime)) {
      throw new AssistantAttachmentError(400, "bad_request", `不支持的图片格式：${uriMime || "unknown"}`);
    }
    if (declaredMime && declaredMime !== uriMime) {
      throw new AssistantAttachmentError(400, "bad_request", "图片 MIME 声明与数据头不一致");
    }
    declaredMime = uriMime;
    rawData = dataUriMatch[2]!;
  }

  if (!declaredMime || !ALLOWED_MIME_SET.has(declaredMime)) {
    throw new AssistantAttachmentError(
      400,
      "bad_request",
      `不支持的附件类型（${declaredMime || "unknown"}），仅允许 PNG/JPEG/WebP/GIF 图片`,
    );
  }

  const compactB64 = rawData.replace(/\s+/g, "");
  if (!compactB64 || compactB64.length % 4 !== 0 || !STRICT_BASE64_RE.test(compactB64)) {
    throw new AssistantAttachmentError(400, "bad_request", "图片 Base64 编码无效");
  }

  const paddingChars = compactB64.endsWith("==") ? 2 : compactB64.endsWith("=") ? 1 : 0;
  const approxDecodedBytes = Math.floor((compactB64.length * 3) / 4) - paddingChars;
  if (approxDecodedBytes <= 0) {
    throw new AssistantAttachmentError(400, "bad_request", "图片内容为空");
  }
  if (approxDecodedBytes > ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes) {
    const limitMb = Math.round(ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes / (1024 * 1024));
    throw new AssistantAttachmentError(400, "bad_request", `单张图片不能超过 ${limitMb} MB`);
  }

  const bytes = Buffer.from(compactB64, "base64");
  if (bytes.length === 0 || bytes.length > ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes) {
    const limitMb = Math.round(ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes / (1024 * 1024));
    throw new AssistantAttachmentError(400, "bad_request", `单张图片不能超过 ${limitMb} MB`);
  }

  const sniffed = sniffVerifiedRasterMime(bytes);
  if (!sniffed) {
    throw new AssistantAttachmentError(
      400,
      "bad_request",
      "图片魔数校验失败：仅支持真实的 PNG/JPEG/WebP/GIF 图片",
    );
  }
  if (sniffed !== declaredMime) {
    throw new AssistantAttachmentError(
      400,
      "bad_request",
      `图片内容格式（${sniffed}）与声明类型（${declaredMime}）不匹配`,
    );
  }

  const name = validateFilename(obj.name, SAFE_EXT_BY_MIME[sniffed]);
  const sniffedDims = sniffRasterImageDimensions(bytes, sniffed);
  const width = sanitizeDimension(obj.width) ?? sniffedDims?.width;
  const height = sanitizeDimension(obj.height) ?? sniffedDims?.height;

  return {
    name,
    mime: sniffed,
    bytes,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

export function toWireAssistantAttachment(record: AssistantAttachmentRecord): AssistantItemAttachment {
  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    mime: record.mime,
    size: record.size,
    ...(record.width !== undefined ? { width: record.width } : {}),
    ...(record.height !== undefined ? { height: record.height } : {}),
    url: `${ASSISTANT_ATTACHMENTS_PREFIX}/${record.id}`,
  };
}

export class AssistantAttachmentStore {
  private readonly store: Store;
  private readonly dir: string;
  private readonly dirWithSep: string;
  private readonly ownsTempDir: boolean;

  constructor(opts: { store: Store; dbPath: string; attachmentsDir?: string }) {
    this.store = opts.store;
    if (opts.attachmentsDir) {
      this.dir = resolve(opts.attachmentsDir);
      this.ownsTempDir = false;
      mkdirSync(this.dir, { recursive: true, mode: ATTACHMENT_DIR_MODE });
    } else if (opts.dbPath === ":memory:" || opts.dbPath.startsWith("file::memory:")) {
      this.dir = resolve(mkdtempSync(join(tmpdir(), "hp-relay-asst-att-")));
      this.ownsTempDir = true;
    } else {
      this.dir = resolve(dirname(resolve(opts.dbPath)), "assistant-attachments");
      this.ownsTempDir = false;
      mkdirSync(this.dir, { recursive: true, mode: ATTACHMENT_DIR_MODE });
    }
    this.dirWithSep = this.dir.endsWith(sep) ? this.dir : `${this.dir}${sep}`;
  }

  get directory(): string {
    return this.dir;
  }

  private resolveSafePath(storageKey: string): string {
    if (!ATTACHMENT_STORAGE_KEY_RE.test(storageKey)) {
      throw new AssistantAttachmentError(400, "bad_request", "无效的附件存储键");
    }
    const target = resolve(this.dir, storageKey);
    if (!target.startsWith(this.dirWithSep)) {
      throw new AssistantAttachmentError(400, "bad_request", "附件路径越界");
    }
    return target;
  }

  /**
   * Atomically validates all uploaded images first (zero partial files written on error),
   * writes verified raster bytes under random safe keys on disk, persists metadata to SQLite,
   * and returns lightweight wire `AssistantItemAttachment[]`.
   */
  saveImageBatch(rawInputs: readonly unknown[], nowMs = Date.now()): AssistantItemAttachment[] {
    if (rawInputs.length === 0) return [];
    if (rawInputs.length > ASSISTANT_ATTACHMENT_LIMITS.maxImages) {
      throw new AssistantAttachmentError(
        400,
        "bad_request",
        `单条消息最多附带 ${ASSISTANT_ATTACHMENT_LIMITS.maxImages} 张图片`,
      );
    }

    // Phase 1: validate every image before touching disk or DB.
    const validated: ValidatedUpload[] = [];
    let totalBytes = 0;
    for (const raw of rawInputs) {
      const item = validateRawImageInput(raw);
      totalBytes += item.bytes.length;
      if (totalBytes > ASSISTANT_ATTACHMENT_LIMITS.maxTotalBytes) {
        const totalMb = Math.round(ASSISTANT_ATTACHMENT_LIMITS.maxTotalBytes / (1024 * 1024));
        throw new AssistantAttachmentError(400, "bad_request", `单条消息图片总大小不能超过 ${totalMb} MB`);
      }
      validated.push(item);
    }

    // Phase 2: write random-named files and record metadata rows.
    const writtenPaths: string[] = [];
    const savedRecords: AssistantAttachmentRecord[] = [];
    try {
      mkdirSync(this.dir, { recursive: true, mode: ATTACHMENT_DIR_MODE });
      for (const item of validated) {
        const id = `att_${randomBytes(ATTACHMENT_ID_RANDOM_BYTES).toString("hex")}`;
        const ext = SAFE_EXT_BY_MIME[item.mime];
        const storageKey = `${id}.${ext}`;
        const filePath = this.resolveSafePath(storageKey);
        writeFileSync(filePath, item.bytes, { mode: ATTACHMENT_FILE_MODE });
        writtenPaths.push(filePath);
        const record: AssistantAttachmentRecord = {
          id,
          kind: "image",
          name: item.name,
          mime: item.mime,
          size: item.bytes.length,
          ...(item.width !== undefined ? { width: item.width } : {}),
          ...(item.height !== undefined ? { height: item.height } : {}),
          storageKey,
          createdAt: nowMs,
        };
        this.store.putAssistantAttachment(record);
        savedRecords.push(record);
      }
    } catch (err) {
      for (const filePath of writtenPaths) {
        try {
          rmSync(filePath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
      for (const rec of savedRecords) {
        try {
          this.store.deleteAssistantAttachment(rec.id);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }

    return savedRecords.map(toWireAssistantAttachment);
  }

  /** Reads verified bytes & metadata for `GET /v1/assistant/attachments/:id`. */
  readForDownload(id: string): { record: AssistantAttachmentRecord; bytes: Buffer } | null {
    if (!ASSISTANT_ATTACHMENT_ID_RE.test(id)) return null;
    const record = this.store.getAssistantAttachment(id);
    if (!record) return null;
    if (!ALLOWED_MIME_SET.has(record.mime)) return null;
    let filePath: string;
    try {
      filePath = this.resolveSafePath(record.storageKey);
    } catch {
      return null;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(filePath);
    } catch {
      return null;
    }
    const sniffed = sniffVerifiedRasterMime(bytes);
    if (!sniffed || sniffed !== record.mime) return null;
    return { record, bytes };
  }

  /** Loads a stored image as `{ mimeType, data }` for real multimodal model & ACP calls. */
  readImageBase64(id: string): { mimeType: AssistantAttachmentMime; data: string } | null {
    const found = this.readForDownload(id);
    if (!found) return null;
    return {
      mimeType: found.record.mime as AssistantAttachmentMime,
      data: found.bytes.toString("base64"),
    };
  }

  /** Deletes all attachment metadata rows and removes every managed attachment file on disk. */
  clearAll(): number {
    const records = this.store.listAssistantAttachments();
    this.store.clearAssistantAttachments();
    const removedKeys = new Set<string>();
    let removed = 0;
    for (const rec of records) {
      removedKeys.add(rec.storageKey);
      try {
        rmSync(this.resolveSafePath(rec.storageKey), { force: true });
        removed += 1;
      } catch {
        // ignore missing or invalid disk entry
      }
    }
    try {
      for (const entry of readdirSync(this.dir)) {
        if (!ATTACHMENT_STORAGE_KEY_RE.test(entry) || removedKeys.has(entry)) continue;
        try {
          rmSync(this.resolveSafePath(entry), { force: true });
          removed += 1;
        } catch {
          // ignore individual unlink error
        }
      }
    } catch {
      // directory may not exist yet
    }
    return removed;
  }

  /**
   * Prunes attachment rows and managed disk files that are no longer referenced by any live
   * assistant thread item (invoked when rolling history drops older items past `MAX_ITEMS`).
   */
  pruneUnreferenced(referencedIds: ReadonlySet<string>): number {
    const records = this.store.listAssistantAttachments();
    const keptStorageKeys = new Set<string>();
    let removed = 0;
    for (const rec of records) {
      if (referencedIds.has(rec.id)) {
        keptStorageKeys.add(rec.storageKey);
        continue;
      }
      try {
        rmSync(this.resolveSafePath(rec.storageKey), { force: true });
      } catch {
        // ignore missing disk file
      }
      if (this.store.deleteAssistantAttachment(rec.id)) {
        removed += 1;
      }
    }
    try {
      for (const entry of readdirSync(this.dir)) {
        if (!ATTACHMENT_STORAGE_KEY_RE.test(entry) || keptStorageKeys.has(entry)) continue;
        try {
          rmSync(this.resolveSafePath(entry), { force: true });
          removed += 1;
        } catch {
          // ignore individual unlink error
        }
      }
    } catch {
      // directory may not exist yet
    }
    return removed;
  }

  close(): void {
    if (this.ownsTempDir) {
      try {
        rmSync(this.dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}
