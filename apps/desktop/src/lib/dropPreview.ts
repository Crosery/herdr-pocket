import { LARGE_PUT_LIMITS, PUT_LIMITS, type PutFile } from "@herdr-pocket/protocol";
import { resolveDropPath, type WorkspaceDragItem } from "./fileDrag";
import { native } from "./native";

export type DropKind = "image" | "video" | "audio" | "pdf" | "document" | "text" | "archive" | "file";

export const KIND_TEXT_ZH: Readonly<Record<DropKind, string>> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  pdf: "PDF",
  document: "文档",
  text: "文本",
  archive: "压缩包",
  file: "文件",
};

const RASTER_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const LOSSLESS_RASTER_LIMIT = Math.floor(1.5 * 1024 * 1024);
export const MAX_INLINE_VIDEO_PREVIEW_BYTES = 32 * 1024 * 1024;

export function shouldSkipVideoPreview(
  kind: DropKind,
  sizeBytes: number,
  opts?: { streamable?: boolean },
): boolean {
  if (opts?.streamable) return false;
  return kind === "video" && sizeBytes > MAX_INLINE_VIDEO_PREVIEW_BYTES;
}

const KIND_BY_EXTENSION: Readonly<Record<string, DropKind>> = {
  png: "image", jpg: "image", jpeg: "image", jfif: "image", webp: "image", gif: "image",
  svg: "image", avif: "image", heic: "image", heif: "image", bmp: "image", ico: "image",
  tif: "image", tiff: "image",

  mp4: "video", webm: "video", mov: "video", m4v: "video", mkv: "video", avi: "video",
  ogv: "video", mpg: "video", mpeg: "video",

  mp3: "audio", wav: "audio", m4a: "audio", aac: "audio", flac: "audio", ogg: "audio",
  oga: "audio", opus: "audio", aiff: "audio", wma: "audio",

  pdf: "pdf",

  doc: "document", docx: "document", ppt: "document", pptx: "document",
  xls: "document", xlsx: "document", odt: "document", ods: "document", odp: "document",
  rtf: "document", pages: "document", numbers: "document", key: "document", epub: "document",

  md: "text", markdown: "text", mdx: "text", txt: "text", log: "text", csv: "text",
  tsv: "text", psv: "text", json: "text", jsonl: "text", ndjson: "text", yaml: "text", yml: "text", toml: "text",
  ini: "text", conf: "text", env: "text", xml: "text", html: "text", htm: "text",
  css: "text", scss: "text", less: "text", js: "text", mjs: "text", cjs: "text",
  jsx: "text", ts: "text", tsx: "text", vue: "text", svelte: "text", py: "text",
  rb: "text", go: "text", rs: "text", java: "text", kt: "text", swift: "text",
  c: "text", h: "text", cc: "text", cpp: "text", hpp: "text", cs: "text", php: "text",
  sh: "text", bash: "text", zsh: "text", fish: "text", sql: "text", graphql: "text",
  lua: "text", r: "text", pl: "text", patch: "text", diff: "text",

  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive",
  xz: "archive", rar: "archive", "7z": "archive", zst: "archive",
};

const KIND_BY_TYPE: Readonly<Record<string, DropKind>> = {
  "application/pdf": "pdf",
  "application/json": "text",
  "application/xml": "text",
  "application/zip": "archive",
  "application/gzip": "archive",
  "application/x-tar": "archive",
};

const KIND_BY_TYPE_PREFIX: readonly (readonly [string, DropKind])[] = [
  ["image/", "image"],
  ["video/", "video"],
  ["audio/", "audio"],
  ["text/", "text"],
];

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg",
  webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif",
  heic: "image/heic", heif: "image/heif", bmp: "image/bmp", ico: "image/x-icon",
  tif: "image/tiff", tiff: "image/tiff",

  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mkv: "video/x-matroska", ogv: "video/ogg", mpg: "video/mpeg", mpeg: "video/mpeg",

  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac",
  flac: "audio/flac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
  aiff: "audio/aiff", aif: "audio/aiff", caf: "audio/x-caf",

  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", log: "text/plain",
  csv: "text/csv", tsv: "text/tab-separated-values", psv: "text/plain",
  json: "application/json", jsonl: "application/json", ndjson: "application/json", yaml: "text/yaml", yml: "text/yaml",
};

export function extensionOf(name: string): string {
  const cut = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const base = cut < 0 ? name : name.slice(cut + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function dropKindOf(name: string, mediaType = ""): DropKind {
  const extension = extensionOf(name);
  if (extension !== "" && Object.hasOwn(KIND_BY_EXTENSION, extension)) return KIND_BY_EXTENSION[extension]!;
  const type = mediaType.split(";")[0]!.trim().toLowerCase();
  if (Object.hasOwn(KIND_BY_TYPE, type)) return KIND_BY_TYPE[type]!;
  for (const [prefix, kind] of KIND_BY_TYPE_PREFIX) {
    if (type.startsWith(prefix)) return kind;
  }
  return "file";
}

export function mediaTypeFor(name: string, declared = ""): string {
  if (dropKindOf(name, declared) === "pdf") return "application/pdf";
  const clean = declared.split(";")[0]!.trim().toLowerCase();
  if (clean !== "") return clean;
  const extension = extensionOf(name);
  return extension !== "" && Object.hasOwn(MIME_BY_EXTENSION, extension)
    ? MIME_BY_EXTENSION[extension]!
    : "";
}

export function kindBadge(name: string): string {
  const extension = extensionOf(name);
  return extension.length === 0 || extension.length > 5 ? "" : extension.toUpperCase();
}

export function formatDropBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? String(Math.round(value)) : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function looksBinary(sample: string): boolean {
  return sample.includes("\u0000") || sample.includes("\uFFFD");
}

export interface StagedAttachment {
  id: string;
  sig: string;
  name: string;
  mime: string;
  size: number;
  kind: DropKind;
  put?: PutFile;
  file?: File;
  hostRef?: string;
  sourceHostId?: string;
  isDir?: boolean;
  openPath?: string;
  openAgentKey?: string;
  previewUrl?: string;
  /** Inline composer anchor token (e.g. `[图片 #1]`) tracking exact cursor insertion position. */
  placeholder?: string;
}

export type SerializedAttachment = Omit<StagedAttachment, "file" | "previewUrl">;

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/** Strips runtime-only `file` and `previewUrl` fields so attachments serialize cleanly across restarts. */
export function serializeAttachment(item: StagedAttachment): SerializedAttachment {
  const { file: _file, previewUrl: _previewUrl, ...rest } = item;
  return {
    ...rest,
    ...(rest.put ? { put: { ...rest.put } } : {}),
  };
}

function localMediaPreviewUrl(kind: DropKind, isDir: boolean | undefined, hostRef: string | undefined): string | undefined {
  if (isDir || !hostRef?.startsWith("/")) return undefined;
  if (kind !== "image" && kind !== "video") return undefined;
  return (
    native.localFileStreamUrl(hostRef) ??
    `pocket-local://localhost/file?${new URLSearchParams({ path: hostRef }).toString()}`
  );
}

/** Restores a serialized attachment, recreating a `previewUrl` Object URL from base64 `put.data` when needed. */
export function hydrateAttachment(s: SerializedAttachment): StagedAttachment {
  const seqMatch = /^att-(\d+)$/.exec(s.id);
  if (seqMatch) {
    const n = Number(seqMatch[1]);
    if (Number.isFinite(n) && n > seq) seq = n;
  }
  let previewUrl: string | undefined;
  if (
    needsObjectUrl(s.kind) &&
    s.put?.data &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    try {
      const bytes = base64ToBytes(s.put.data);
      const mime = s.kind === "pdf" ? "application/pdf" : (s.put.mime || s.mime || "application/octet-stream");
      previewUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    } catch {
      previewUrl = undefined;
    }
  }
  if (!previewUrl) {
    previewUrl = localMediaPreviewUrl(s.kind, s.isDir, s.hostRef);
  }
  return {
    ...s,
    ...(s.put ? { put: { ...s.put } } : {}),
    ...(previewUrl ? { previewUrl } : {}),
  };
}

export function stageWorkspaceDragItem(item: WorkspaceDragItem, targetHostId: string): StagedAttachment {
  const hostRef = resolveDropPath(item, targetHostId);
  const isDir = item.kind === "dir";
  const mime = isDir ? "inode/directory" : mediaTypeFor(item.name) || "application/octet-stream";
  const kind: DropKind = isDir ? "file" : dropKindOf(item.name, mime);
  const previewUrl = localMediaPreviewUrl(kind, isDir, hostRef);
  return {
    id: `att-${++seq}`,
    sig: `ws:${item.agentKey}:${item.kind}:${item.relPath}`,
    name: item.name,
    mime,
    size: 0,
    kind,
    hostRef,
    sourceHostId: item.hostId,
    isDir,
    openPath: item.relPath,
    openAgentKey: item.agentKey,
    ...(previewUrl ? { previewUrl } : {}),
  };
}

const RASTER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Sniffs real raster image format from header magic bytes (mirrors hostd put.ts checks). */
export function sniffRasterImageMime(b: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | "image/gif" | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.length > 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    b.length > 6 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    b.length > 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function alignNameExtension(name: string, ext: string): string {
  const clean = name.trim() || "image";
  if (/\.[^./\\]+$/.test(clean)) return clean.replace(/\.[^./\\]+$/, `.${ext}`);
  return `${clean}.${ext}`;
}

/**
 * Aligns a staged `PutFile`'s declared MIME & filename extension with its actual raster magic bytes
 * so misnamed screenshots (e.g. JPEG/WebP bytes stored as `.png`) never fail hostd validation.
 */
export function normalizePutFileMime(put: PutFile): PutFile {
  const cleanMime = (put.mime || "").split(";")[0]!.trim().toLowerCase();
  if (!RASTER_MIMES.has(cleanMime) && !cleanMime.startsWith("image/")) return put;
  if (!put.data) return put;
  try {
    // Decode only the first 24 base64 chars (~18 bytes) — enough for every raster header without copying MBs.
    const headB64 = put.data.slice(0, 24);
    const padLen = headB64.length % 4 === 0 ? 0 : 4 - (headB64.length % 4);
    const headBytes = base64ToBytes(headB64 + "=".repeat(padLen));
    const actual = sniffRasterImageMime(headBytes);
    if (!actual || actual === cleanMime) return put;
    const ext = RASTER_EXT_BY_MIME[actual] ?? "jpg";
    return { ...put, mime: actual, name: alignNameExtension(put.name, ext) };
  } catch {
    return put;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function encodeRasterToJpeg(file: File, maxSide = 1280): Promise<{ put: PutFile; size: number }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`无法解析图片 ${file.name}`));
    el.src = dataUrl;
  });
  const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round((img.width || 1) * scale));
  const h = Math.max(1, Math.round((img.height || 1) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error(`无法处理图片 ${file.name}`);
  ctx.drawImage(img, 0, 0, w, h);
  const jpegUrl = canvas.toDataURL("image/jpeg", 0.84);
  const data = jpegUrl.split(",")[1] ?? "";
  if (!data) throw new Error(`转换图片 ${file.name} 失败`);
  const baseName = file.name.replace(/\.[^.]+$/, "") || "image";
  const bytes = Math.floor((data.length * 3) / 4);
  return { put: { name: `${baseName}.jpg`, mime: "image/jpeg", data }, size: bytes };
}

function needsObjectUrl(kind: DropKind): boolean {
  return kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";
}

function fileSignature(f: File): string {
  return `${f.name}\0${f.size}\0${f.lastModified}`;
}

function approxDecodedBytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

let seq = 0;

/**
 * Validates, deduplicates and encodes dropped/pasted files into {@link StagedAttachment}s.
 * Keeps raster PNG/JPEG/WebP/GIF lossless up to 1.5 MB, downscales larger or exotic images,
 * and encodes media/documents/text up to `maxFileBytes` and `maxTotalBytes`.
 */
export async function prepareDroppedFiles(
  existing: readonly StagedAttachment[],
  incoming: readonly File[],
  maxFiles: number,
  maxFileBytes: number,
  maxTotalBytes: number,
): Promise<{ added: StagedAttachment[]; notice?: string }> {
  const seen = new Set(existing.map((a) => a.sig));
  let total = existing.reduce((sum, a) => sum + (a.put ? approxDecodedBytes(a.put.data) : 0), 0);
  const added: StagedAttachment[] = [];
  let notice: string | undefined;

  for (const file of incoming) {
    if (existing.length + added.length >= maxFiles) {
      notice = `一次最多附带 ${maxFiles} 个文件`;
      break;
    }
    const sig = fileSignature(file);
    if (seen.has(sig)) continue;
    seen.add(sig);

    if (file.size === 0) {
      notice = `已跳过空文件「${file.name}」`;
      continue;
    }

    const mime = mediaTypeFor(file.name, file.type);
    const kind = dropKindOf(file.name, mime);
    const name = file.name || "attachment";

    let put: PutFile | undefined;
    let encodedBytes = 0;
    if (kind === "image" && mime !== "image/svg+xml" && (!RASTER_MIMES.has(mime) || file.size > LOSSLESS_RASTER_LIMIT)) {
      const encoded = await encodeRasterToJpeg(file);
      put = encoded.put;
      encodedBytes = encoded.size;
      if (encodedBytes > maxFileBytes) {
        notice = `「${name}」压缩后仍超过 ${Math.floor(maxFileBytes / 1024 / 1024)} MB 上限`;
        continue;
      }
      if (total + encodedBytes > maxTotalBytes) {
        notice = `附件总大小一次最多 ${Math.floor(maxTotalBytes / 1024 / 1024)} MB`;
        break;
      }
      total += encodedBytes;
    } else if (file.size <= maxFileBytes && file.size <= PUT_LIMITS.fileBytes) {
      const buf = new Uint8Array(await file.arrayBuffer());
      const actualRaster = kind === "image" && mime !== "image/svg+xml" ? sniffRasterImageMime(buf) : null;
      if (kind === "image" && mime !== "image/svg+xml" && RASTER_MIMES.has(mime) && !actualRaster) {
        // Misnamed non-raster image (e.g. HEIC/AVIF/BMP/TIFF saved with `.png`/`.jpg`): transcode cleanly to JPEG.
        const encoded = await encodeRasterToJpeg(file);
        put = encoded.put;
        encodedBytes = encoded.size;
        if (encodedBytes > maxFileBytes) {
          notice = `「${name}」压缩后仍超过 ${Math.floor(maxFileBytes / 1024 / 1024)} MB 上限`;
          continue;
        }
        if (total + encodedBytes > maxTotalBytes) {
          notice = `附件总大小一次最多 ${Math.floor(maxTotalBytes / 1024 / 1024)} MB`;
          break;
        }
        total += encodedBytes;
      } else {
        if (total + buf.byteLength > maxTotalBytes) {
          notice = `附件总大小一次最多 ${Math.floor(maxTotalBytes / 1024 / 1024)} MB`;
          break;
        }
        const effectiveMime = actualRaster ?? (mime || "application/octet-stream");
        const effectiveName = actualRaster && actualRaster !== mime
          ? alignNameExtension(name, RASTER_EXT_BY_MIME[actualRaster] ?? "jpg")
          : name;
        put = { name: effectiveName, mime: effectiveMime, data: bytesToBase64(buf) };
        encodedBytes = buf.byteLength;
        total += encodedBytes;
      }
    } else if (file.size <= LARGE_PUT_LIMITS.maxFileBytes) {
      // Large non-image files (e.g. >5 MB videos) stream on send via P2P / chunked upload
      // without loading hundreds of MB of base64 into JS memory during staging.
      put = undefined;
    } else {
      notice = `「${name}」超过 ${Math.floor(LARGE_PUT_LIMITS.maxFileBytes / 1024 / 1024)} MB 上限`;
      continue;
    }

    let previewUrl: string | undefined;
    if (needsObjectUrl(kind) && !shouldSkipVideoPreview(kind, file.size, { streamable: true })) {
      if ((kind === "video" || kind === "audio") && native.available()) {
        // Stream via Tauri's loopback HTTP/1.1 Range media server so macOS WKWebView AVPlayer
        // hardware-decodes large or QuickTime-branded recordings instead of failing on `blob:tauri://`.
        previewUrl = (await native.stageLocalMediaFile(file)) ?? undefined;
      }
      if (!previewUrl) {
        const blob = kind === "pdf" && file.type !== "application/pdf"
          ? new Blob([file], { type: "application/pdf" })
          : file;
        previewUrl = URL.createObjectURL(blob);
      }
    }

    added.push({
      id: `att-${++seq}`,
      sig,
      name,
      mime: put?.mime || mime || "application/octet-stream",
      size: file.size,
      kind,
      ...(put ? { put } : {}),
      file,
      previewUrl,
    });
  }

  return { added, notice };
}

export function revokeAttachment(item: StagedAttachment): void {
  if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
}
