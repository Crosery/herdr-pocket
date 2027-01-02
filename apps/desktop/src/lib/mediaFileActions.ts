/**
 * Single-source-of-truth media extension registry, full-path resolver, and universal
 * "Open Externally" (`外部打开`) + "Reveal in Finder / Explorer" (`在访达中显示`) dispatcher.
 *
 * Handles:
 * 1. Local computer files (direct native Tauri `local_open_file` / `local_reveal_in_folder`,
 *    eagerly resolving `localHostId` on cold start so local actions never silently vanish).
 * 2. Remote computer files (materializes via fast P2P direct / Relay chunked fetch into a
 *    bounded local temp cache and opens in local OS default app or reveals in local Finder).
 * 3. In-memory `blob:` / `data:` assistant media attachments (materializes to local temp
 *    cache on desktop or triggers clean browser download fallback on Web/H5).
 */
import { copyToClipboard, detectPlatform, openExternalUrl, type PlatformKind } from "./bridge";
import { receiveRelayFile } from "./fileFullLoad";
import { ensureLocalHostDeviceId, localHostIdStore } from "./fonts";
import {
  canActOnLocalFile,
  isAbsoluteOrHomePath,
  openLocalFileDefault,
  revealInFolderLabel,
  revealInFolderShortLabel,
  revealLocalFile,
} from "./localFileActions";
import { native } from "./native";
import { fetchPortalFileP2p } from "./portalClient";
import { rpcCall } from "./relay";

/** Matches Rust `MAX_MATERIALIZE_MEDIA_BYTES` (64 MiB) for single-shot IPC media cache open. */
export const MAX_INLINE_MATERIALIZE_BYTES = 64 * 1024 * 1024;
const BASE64_ENCODE_CHUNK_BYTES = 32 * 1024;
const BLOB_DOWNLOAD_REVOKE_DELAY_MS = 10_000;

export const RASTER_IMAGE_MEDIA_EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif",
  "heic", "heif", "tiff", "tif", "jxl",
] as const;

export const IMAGE_MEDIA_EXTS = [...RASTER_IMAGE_MEDIA_EXTS, "svg"] as const;

export const VIDEO_MEDIA_EXTS = [
  "mp4", "mov", "webm", "m4v", "mkv", "avi", "ogv", "mpg", "mpeg", "flv", "wmv", "3gp",
] as const;

export const AUDIO_MEDIA_EXTS = [
  "mp3", "wav", "ogg", "flac", "m4a", "aac", "opus", "weba", "aiff", "aif", "caf", "wma",
] as const;

export const ALL_MEDIA_FILE_EXTS: readonly string[] = [
  ...IMAGE_MEDIA_EXTS,
  ...VIDEO_MEDIA_EXTS,
  ...AUDIO_MEDIA_EXTS,
];

const RASTER_IMAGE_SET = new Set<string>(RASTER_IMAGE_MEDIA_EXTS);
const IMAGE_SET = new Set<string>(IMAGE_MEDIA_EXTS);
const VIDEO_SET = new Set<string>(VIDEO_MEDIA_EXTS);
const AUDIO_SET = new Set<string>(AUDIO_MEDIA_EXTS);
const DOC_SET = new Set<string>(["pdf", "doc", "docx", "rtf", "odt", "xls", "xlsx", "ods", "ppt", "pptx"]);

export type MediaFileKind = "image" | "video" | "audio" | "pdf" | "document" | "other";

/** Extracts lowercase extension without dot, stripping query/hash/line suffixes cleanly. */
export function extractFileExtension(rawPath: string | undefined | null): string {
  if (!rawPath) return "";
  const cleaned = rawPath
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/:\d+(?::\d+)?(?:-\d+)?$/, "")
    .replace(/[\\/]+$/, "");
  const base = cleaned.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isRasterImagePath(path: string | undefined | null): boolean {
  return RASTER_IMAGE_SET.has(extractFileExtension(path));
}

export function isExtendedImagePath(path: string | undefined | null): boolean {
  return IMAGE_SET.has(extractFileExtension(path));
}

export function isExtendedVideoPath(path: string | undefined | null): boolean {
  return VIDEO_SET.has(extractFileExtension(path));
}

export function isExtendedAudioPath(path: string | undefined | null): boolean {
  return AUDIO_SET.has(extractFileExtension(path));
}

export function classifyMediaFileKind(path: string | undefined | null): MediaFileKind {
  const ext = extractFileExtension(path);
  if (!ext) return "other";
  if (IMAGE_SET.has(ext)) return "image";
  if (VIDEO_SET.has(ext)) return "video";
  if (AUDIO_SET.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (DOC_SET.has(ext)) return "document";
  return "other";
}

function stripFileScheme(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw;
  let rest = raw.slice("file://".length);
  if (/^localhost\//i.test(rest)) rest = rest.slice("localhost".length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // keep raw string if malformed
  }
  if (/^\/[A-Za-z]:(?:\/|\\)/.test(rest)) rest = rest.slice(1);
  return rest;
}

function joinNormalizedPath(base: string, rel: string): string {
  const normBase = stripFileScheme(base).replace(/\\/g, "/").replace(/\/+$/, "");
  const isWinDrive = /^[A-Za-z]:(?:\/|$)/.test(normBase);
  const drive = isWinDrive ? normBase.slice(0, 2) : "";
  const isTilde = normBase === "~" || normBase.startsWith("~/");
  const baseBody = isWinDrive ? normBase.slice(2) : isTilde ? normBase.slice(1) : normBase;
  const segs = baseBody.split("/").filter(Boolean);
  for (const seg of rel.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segs.length > 0) segs.pop();
      continue;
    }
    segs.push(seg);
  }
  if (isWinDrive) return `${drive}/${segs.join("/")}`;
  if (isTilde) return segs.length > 0 ? `~/${segs.join("/")}` : "~";
  return `/${segs.join("/")}`;
}

/** Resolves the most complete human-readable full path for display, copy, and OS reveal actions. */
export function resolveDisplayFullPath(opts: {
  path?: string;
  absPath?: string;
  resolvedPath?: string;
  agentCwd?: string;
}): string {
  const resolved = opts.resolvedPath?.trim();
  if (resolved) return stripFileScheme(resolved);
  const abs = opts.absPath?.trim();
  if (abs) return stripFileScheme(abs);
  const raw = opts.path?.trim() ?? "";
  if (!raw) return "";
  const unschemed = stripFileScheme(raw);
  if (isAbsoluteOrHomePath(unschemed)) return unschemed;
  const cwd = opts.agentCwd?.trim();
  if (cwd && isAbsoluteOrHomePath(cwd)) {
    return joinNormalizedPath(cwd, unschemed);
  }
  return unschemed;
}

export function deriveMediaFileName(opts: { fileName?: string; path?: string; absPath?: string; resolvedPath?: string }): string {
  const explicit = opts.fileName?.trim();
  if (explicit) return explicit;
  const full = resolveDisplayFullPath(opts);
  const base = full.split(/[\\/]/).filter(Boolean).pop();
  return base || "media-file";
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += BASE64_ENCODE_CHUNK_BYTES) {
    const chunk = bytes.subarray(i, Math.min(bytes.byteLength, i + BASE64_ENCODE_CHUNK_BYTES));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function toLocalFileUrl(filePath: string): string {
  const norm = stripFileScheme(filePath).replace(/\\/g, "/");
  const encoded = norm
    .split("/")
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

export interface UniversalMediaActionTarget {
  path?: string;
  absPath?: string;
  resolvedPath?: string;
  agentCwd?: string;
  deviceId?: string;
  agentKey?: string;
  localHostId?: string | null;
  mediaUrl?: string | null;
  fileName?: string;
  platform?: PlatformKind;
  notify?: (msg: string, isError?: boolean) => void;
}

export interface UniversalMediaActionResult {
  readonly ok: boolean;
  readonly mode: "local" | "remote_materialized" | "browser_fallback" | "copied_path" | "failed";
  readonly path?: string;
  readonly message: string;
}

export interface UniversalMediaActionDeps {
  isNativeAvailable: () => boolean;
  getLocalHostId: () => Promise<string | null>;
  revealLocal: (target: { path: string; absPath?: string; agentCwd?: string }) => Promise<void>;
  openLocal: (target: { path: string; absPath?: string; agentCwd?: string }) => Promise<void>;
  materializeAndOpen: (params: { fileName: string; bytesBase64: string; revealOnly: boolean }) => Promise<string>;
  fetchRemoteBytes: (opts: {
    deviceId?: string;
    agentKey?: string;
    path: string;
    cwd?: string;
    mediaUrl?: string | null;
  }) => Promise<Uint8Array>;
  openExternal: (url: string) => Promise<void>;
  copyPath: (text: string) => Promise<boolean>;
  detectPlatform: () => PlatformKind;
}

async function defaultFetchRemoteOrMediaBytes(opts: {
  deviceId?: string;
  agentKey?: string;
  path: string;
  cwd?: string;
  mediaUrl?: string | null;
}): Promise<Uint8Array> {
  if (opts.mediaUrl) {
    try {
      const res = await fetch(opts.mediaUrl, { cache: "no-store" });
      if (res.ok) {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > 0) return new Uint8Array(ab);
      }
    } catch {
      // Fall through to remote host RPC ticket fetch below when deviceId is present.
    }
  }
  if (!opts.deviceId || !opts.path) {
    throw new Error("缺少可读取的媒体来源");
  }
  const ticket = await rpcCall(opts.deviceId, "portal.fileTicket", {
    ...(opts.agentKey ? { agent: opts.agentKey } : {}),
    path: opts.path,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  if (ticket.size > MAX_INLINE_MATERIALIZE_BYTES) {
    throw new Error("文件超过 64 MB 缓存上限，请先点击下载保存到本地后再打开");
  }
  const p2p = await fetchPortalFileP2p(opts.deviceId, ticket);
  if (p2p) {
    return new Uint8Array(await p2p.blob.arrayBuffer());
  }
  const blob = await receiveRelayFile(ticket, (offset, length) =>
    rpcCall(opts.deviceId!, "files.readChunk", {
      ...(opts.agentKey ? { agent: opts.agentKey } : {}),
      path: opts.path,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      offset,
      length,
    }),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

const DEFAULT_MEDIA_ACTION_DEPS: UniversalMediaActionDeps = {
  isNativeAvailable: () => native.available(),
  getLocalHostId: async () => localHostIdStore.get() ?? (await ensureLocalHostDeviceId()),
  revealLocal: revealLocalFile,
  openLocal: openLocalFileDefault,
  materializeAndOpen: (params) => native.localMaterializeAndOpen(params),
  fetchRemoteBytes: defaultFetchRemoteOrMediaBytes,
  openExternal: openExternalUrl,
  copyPath: copyToClipboard,
  detectPlatform,
};

function triggerBrowserDownload(bytes: Uint8Array, fileName: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const url = URL.createObjectURL(new Blob([copy]));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), BLOB_DOWNLOAD_REVOKE_DELAY_MS);
  return true;
}

async function runUniversalMediaAction(
  mode: "open" | "reveal",
  opts: UniversalMediaActionTarget,
  depsOverride?: Partial<UniversalMediaActionDeps>,
): Promise<UniversalMediaActionResult> {
  const deps: UniversalMediaActionDeps = depsOverride
    ? { ...DEFAULT_MEDIA_ACTION_DEPS, ...depsOverride }
    : DEFAULT_MEDIA_ACTION_DEPS;
  const platform = opts.platform ?? deps.detectPlatform();
  const revealShort = revealInFolderShortLabel(platform);
  const fullPath = resolveDisplayFullPath(opts);
  const fileName = deriveMediaFileName(opts);
  const nativeAvailable = deps.isNativeAvailable();

  const localHostId =
    opts.localHostId
      ? opts.localHostId
      : nativeAvailable
        ? await deps.getLocalHostId().catch(() => null)
        : null;

  const isLocal = Boolean(
    (opts.path || opts.absPath || opts.resolvedPath) &&
      canActOnLocalFile({
        nativeAvailable,
        agentDeviceId: opts.deviceId,
        agentCwd: opts.agentCwd,
        localHostId,
        path: opts.resolvedPath || opts.path || opts.absPath || "",
        absPath: opts.resolvedPath || opts.absPath,
      }),
  );

  // 1. Local file on this computer -> direct native open / Finder reveal.
  if (isLocal) {
    const target = {
      path: opts.resolvedPath || opts.path || opts.absPath || "",
      absPath: opts.resolvedPath || opts.absPath,
      agentCwd: opts.agentCwd,
    };
    try {
      if (mode === "reveal") {
        await deps.revealLocal(target);
        const msg = `已${revealShort}`;
        return { ok: true, mode: "local", path: fullPath, message: msg };
      }
      await deps.openLocal(target);
      return { ok: true, mode: "local", path: fullPath, message: "已用系统默认应用打开" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : mode === "reveal" ? `无法${revealInFolderLabel(platform)}` : "无法用系统默认应用打开";
      opts.notify?.(msg, true);
      return { ok: false, mode: "failed", path: fullPath, message: msg };
    }
  }

  // 2. Remote computer file or in-memory blob/data URL on Tauri desktop -> materialize to local cache + open/reveal.
  if (nativeAvailable && (opts.deviceId || opts.mediaUrl)) {
    try {
      const bytes = await deps.fetchRemoteBytes({
        deviceId: opts.deviceId,
        agentKey: opts.agentKey,
        path: opts.resolvedPath || opts.absPath || opts.path || "",
        cwd: opts.agentCwd,
        mediaUrl: opts.mediaUrl,
      });
      if (bytes.byteLength > MAX_INLINE_MATERIALIZE_BYTES) {
        if (triggerBrowserDownload(bytes, fileName)) {
          const msg = "文件较大，已触发浏览器下载到本地";
          opts.notify?.(msg);
          return { ok: true, mode: "browser_fallback", path: fullPath, message: msg };
        }
        if (fullPath) {
          const copied = await deps.copyPath(fullPath);
          const msg = copied ? "文件超过 64 MB 缓存上限，已复制完整路径" : "文件超过 64 MB 缓存上限";
          opts.notify?.(msg, !copied);
          return { ok: copied, mode: copied ? "copied_path" : "failed", path: fullPath, message: msg };
        }
        const msg = "文件超过 64 MB 缓存上限，请先下载到本地";
        opts.notify?.(msg, true);
        return { ok: false, mode: "failed", path: fullPath, message: msg };
      }
      const localPath = await deps.materializeAndOpen({
        fileName,
        bytesBase64: uint8ArrayToBase64(bytes),
        revealOnly: mode === "reveal",
      });
      const msg = mode === "reveal" ? `已缓存到本地并${revealShort}` : "已缓存到本地并用系统默认应用打开";
      opts.notify?.(msg);
      return { ok: true, mode: "remote_materialized", path: localPath, message: msg };
    } catch (err) {
      const msg = err instanceof Error ? err.message : mode === "reveal" ? "拉取远端文件以在访达显示失败" : "拉取远端文件以外部打开失败";
      opts.notify?.(msg, true);
      return { ok: false, mode: "failed", path: fullPath, message: msg };
    }
  }

  // 3. Non-Tauri Web/H5 fallback: never silently do nothing.
  if (mode === "open") {
    const targetUrl = opts.mediaUrl || (fullPath && isAbsoluteOrHomePath(fullPath) ? toLocalFileUrl(fullPath) : "");
    if (targetUrl) {
      try {
        await deps.openExternal(targetUrl);
        return { ok: true, mode: "browser_fallback", path: fullPath, message: "已在新窗口/默认应用中打开" };
      } catch {
        // Fall through to path copy below.
      }
    }
  }

  if (fullPath) {
    const copied = await deps.copyPath(fullPath);
    const msg = copied
      ? `当前浏览器环境不支持直接${mode === "reveal" ? revealShort : "外部打开"}，已复制完整路径`
      : "当前环境不支持此操作";
    opts.notify?.(msg, !copied);
    return { ok: copied, mode: copied ? "copied_path" : "failed", path: fullPath, message: msg };
  }

  const msg = "缺少可用的文件路径或媒体来源";
  opts.notify?.(msg, true);
  return { ok: false, mode: "failed", message: msg };
}

/** Opens any local, remote, or in-memory media/file in the OS default external application. */
export function openFileExternally(
  opts: UniversalMediaActionTarget,
  depsOverride?: Partial<UniversalMediaActionDeps>,
): Promise<UniversalMediaActionResult> {
  return runUniversalMediaAction("open", opts, depsOverride);
}

/** Reveals any local, remote, or in-memory media/file in Finder (macOS) / Explorer (Windows) / file manager. */
export function revealFileInFolder(
  opts: UniversalMediaActionTarget,
  depsOverride?: Partial<UniversalMediaActionDeps>,
): Promise<UniversalMediaActionResult> {
  return runUniversalMediaAction("reveal", opts, depsOverride);
}
