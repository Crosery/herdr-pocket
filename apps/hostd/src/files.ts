// Read-only view of an agent's working folder (`files.list`, `files.read`). Nothing outside the
// folder is listed or read: paths are relative, `..` is refused, and every path is resolved to its
// real location (symlinks followed) and checked to be inside the folder's real location. Files that
// may hold keys are listed but never read, and so is this computer's own herdr-pocket folder.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  FILES_IGNORED,
  FILES_LIMITS,
  cutEncodedChunkBoundary,
  decodeBytesWithEncoding,
  detectFileEncoding,
  encodeTextWithEncoding,
  hasFileEncodingBom,
  normalizeFileEncoding,
  type FileEncoding,
  type FileEntry,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { boundedMap, FS_READ_WIDTH } from "./boundedMap.ts";
import { annotateEntriesGitStatus } from "./git.ts";
import { evaluateConditionalFileReadHandle } from "./fileReadConditional.ts";

const execFileAsync = promisify(execFile);

export type FilesErrorCode = "bad_request" | "forbidden" | "not_found" | "conflict";

export class FilesError extends Error {
  code: FilesErrorCode;
  constructor(code: FilesErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const ICLOUD_DATALESS_MESSAGE = "该文件目前仅保存在 iCloud 云端，已尝试触发本机下载，请稍候重试或在 Finder 中下载";
const ICLOUD_DOWNLOAD_COOLDOWN_MS = 60_000;
const ICLOUD_DOWNLOAD_MAX_CACHE = 256;
const icloudDownloadCooldown = new Map<string, number>();

/** True when reading a macOS iCloud dataless file fails with errno -11 / EDEADLK. */
export function isMacDatalessError(err: unknown, plat: NodeJS.Platform = process.platform): boolean {
  if (plat !== "darwin" || !err || typeof err !== "object") return false;
  const e = err as { errno?: unknown; code?: unknown };
  return e.errno === -11 || e.code === "EDEADLK";
}

function triggerMacICloudDownload(realPath: string): void {
  if (process.platform !== "darwin") return;
  const now = Date.now();
  const last = icloudDownloadCooldown.get(realPath);
  if (last !== undefined && now - last < ICLOUD_DOWNLOAD_COOLDOWN_MS) return;
  if (icloudDownloadCooldown.size >= ICLOUD_DOWNLOAD_MAX_CACHE) {
    const oldest = icloudDownloadCooldown.keys().next().value;
    if (oldest !== undefined) icloudDownloadCooldown.delete(oldest);
  }
  icloudDownloadCooldown.set(realPath, now);
  try {
    const child = spawn("/usr/bin/brctl", ["download", realPath], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Best-effort only; ignore spawn errors.
  }
}

export async function readHandleSlice(
  fh: Pick<FileHandle, "read">,
  realPath: string,
  buf: Buffer,
  offset: number,
  length: number,
  position: number,
  opts?: { platform?: NodeJS.Platform; triggerDownload?: (p: string) => void },
): Promise<number> {
  try {
    return (await fh.read(buf, offset, length, position)).bytesRead;
  } catch (e) {
    if (isMacDatalessError(e, opts?.platform ?? process.platform)) {
      (opts?.triggerDownload ?? triggerMacICloudDownload)(realPath);
      throw new FilesError("not_found", ICLOUD_DATALESS_MESSAGE);
    }
    throw e;
  }
}

/** Names of files and folders that hold keys or credentials: listed, never read or opened. */
const PRIVATE_NAME =
  /^(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.netrc|\.pgpass|\.git-credentials|\.npmrc|\.pypirc|keychains|\.env(\.(?!example$|sample$|template$|dist$).+)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.+\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

const MEDIA_MIME: Record<string, { mime: string; kind: "pdf" | "audio" | "video" }> = {
  pdf: { mime: "application/pdf", kind: "pdf" },
  mp3: { mime: "audio/mpeg", kind: "audio" },
  wav: { mime: "audio/wav", kind: "audio" },
  ogg: { mime: "audio/ogg", kind: "audio" },
  flac: { mime: "audio/flac", kind: "audio" },
  m4a: { mime: "audio/mp4", kind: "audio" },
  aac: { mime: "audio/aac", kind: "audio" },
  opus: { mime: "audio/opus", kind: "audio" },
  weba: { mime: "audio/webm", kind: "audio" },
  aiff: { mime: "audio/aiff", kind: "audio" },
  aif: { mime: "audio/aiff", kind: "audio" },
  caf: { mime: "audio/x-caf", kind: "audio" },
  mp4: { mime: "video/mp4", kind: "video" },
  webm: { mime: "video/webm", kind: "video" },
  mov: { mime: "video/quicktime", kind: "video" },
  m4v: { mime: "video/x-m4v", kind: "video" },
  mkv: { mime: "video/x-matroska", kind: "video" },
  avi: { mime: "video/x-msvideo", kind: "video" },
  ogv: { mime: "video/ogg", kind: "video" },
  mpg: { mime: "video/mpeg", kind: "video" },
  mpeg: { mime: "video/mpeg", kind: "video" },
};

const OFFICE_MIME: Record<string, { mime: string; kind: "document" | "spreadsheet" | "presentation" }> = {
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "document" },
  doc: { mime: "application/msword", kind: "document" },
  rtf: { mime: "application/rtf", kind: "document" },
  odt: { mime: "application/vnd.oasis.opendocument.text", kind: "document" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "spreadsheet" },
  xls: { mime: "application/vnd.ms-excel", kind: "spreadsheet" },
  ods: { mime: "application/vnd.oasis.opendocument.spreadsheet", kind: "spreadsheet" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "presentation" },
};

const MEDIA_MAX_BYTES = 64 * 1024 * 1024;
const OFFICE_MAX_BYTES = 32 * 1024 * 1024;

/** Default longest-edge dimension (px) for downscaled inline image thumbnails. */
export const THUMB_DEFAULT_MAX_PX = 480;
/** Minimum allowed thumbnail longest edge (px) to prevent degenerate outputs. */
export const THUMB_MIN_PX = 64;
/** Maximum allowed thumbnail longest edge (px) to cap encode cost and payload size. */
export const THUMB_MAX_PX = 1024;
/** Raster images <= 24 KiB are already tiny; pass through raw bytes without spawning an encoder. */
export const THUMB_PASSTHROUGH_MAX_BYTES = 24 * 1024;
/** Max source image byte size (256 MiB) eligible for server-side downscaled thumbnail generation. */
export const THUMB_SOURCE_MAX_BYTES = 256 * 1024 * 1024;
/** Max raw image size (1 MiB) allowed to fall back inline when thumbnail encoding fails; larger files return truncated instead of flooding Relay WS. */
export const THUMB_FALLBACK_RAW_MAX_BYTES = 1024 * 1024;
/** Maximum thumbnail entries held in hostd LRU memory cache. */
export const THUMB_CACHE_MAX_ENTRIES = 256;
/** Maximum aggregate raw-byte size of cached thumbnails in hostd memory (16 MiB). */
export const THUMB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum concurrent external image-encoder child processes on this host. */
export const THUMB_GEN_CONCURRENCY = 3;
/** Execution timeout (ms) per thumbnail encoder invocation. */
export const THUMB_GEN_TIMEOUT_MS = 3_500;
/** JPEG encoder quality (1-100) balancing sharp inline preview legibility and compact ~10-25 KB size. */
export const THUMB_JPEG_QUALITY = 78;
/** WebP encoder quality (1-100) for cross-platform `cwebp` fallback. */
export const THUMB_WEBP_QUALITY = 75;
/** ffmpeg `-q:v` JPEG quality scale (2-31, lower is higher quality) matching ~78% JPEG quality. */
const THUMB_FFMPEG_QV = 5;
/** Random byte count for collision-free temp thumbnail files in `os.tmpdir()`. */
const THUMB_TMP_ID_BYTES = 8;
/** Max stdio buffer (bytes) captured from external thumbnail encoder processes. */
const THUMB_ENCODER_MAX_STDIO_BYTES = 256 * 1024;

interface ThumbCacheEntry {
  base64: string;
  mime: string;
  bytes: number;
}

const thumbCache = new Map<string, ThumbCacheEntry>();
let thumbCacheTotalBytes = 0;
const thumbInFlight = new Map<string, Promise<ThumbCacheEntry | null>>();
let thumbGenActive = 0;
const thumbGenWaiters: Array<() => void> = [];
let thumbEncodeCount = 0;

/** Clamps a client-requested thumbnail dimension into `[THUMB_MIN_PX, THUMB_MAX_PX]`. */
export function clampThumbMaxPx(v?: unknown): number {
  return clamp(v, THUMB_MIN_PX, THUMB_MAX_PX, THUMB_DEFAULT_MAX_PX);
}

/** Clears the hostd thumbnail cache and test counters (for deterministic unit tests). */
export function clearThumbnailCacheForTest(): void {
  thumbCache.clear();
  thumbCacheTotalBytes = 0;
  thumbEncodeCount = 0;
}

/** Exposes thumbnail cache/encode metrics for deterministic regression & stress tests. */
export function getThumbnailStatsForTest(): {
  cacheEntries: number;
  cacheBytes: number;
  inFlight: number;
  encodeCount: number;
} {
  return {
    cacheEntries: thumbCache.size,
    cacheBytes: thumbCacheTotalBytes,
    inFlight: thumbInFlight.size,
    encodeCount: thumbEncodeCount,
  };
}

function getThumbFromCache(key: string): ThumbCacheEntry | undefined {
  const hit = thumbCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU recency.
  thumbCache.delete(key);
  thumbCache.set(key, hit);
  return hit;
}

function putThumbInCache(key: string, entry: ThumbCacheEntry): void {
  if (entry.bytes <= 0 || entry.bytes > THUMB_CACHE_MAX_BYTES) return;
  const prev = thumbCache.get(key);
  if (prev) {
    thumbCacheTotalBytes = Math.max(0, thumbCacheTotalBytes - prev.bytes);
    thumbCache.delete(key);
  }
  while (
    thumbCache.size >= THUMB_CACHE_MAX_ENTRIES ||
    (thumbCache.size > 0 && thumbCacheTotalBytes + entry.bytes > THUMB_CACHE_MAX_BYTES)
  ) {
    const oldestKey = thumbCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = thumbCache.get(oldestKey);
    thumbCache.delete(oldestKey);
    if (oldestVal) {
      thumbCacheTotalBytes = Math.max(0, thumbCacheTotalBytes - oldestVal.bytes);
    }
  }
  thumbCache.set(key, entry);
  thumbCacheTotalBytes += entry.bytes;
}

async function withThumbGenSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (thumbGenActive >= THUMB_GEN_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      thumbGenWaiters.push(resolve);
    });
  }
  thumbGenActive += 1;
  try {
    return await fn();
  } finally {
    thumbGenActive -= 1;
    const next = thumbGenWaiters.shift();
    if (next) next();
  }
}

async function runThumbEncoder(
  cmd: string,
  args: string[],
  tmpOut: string,
  mime: string,
  origSize: number,
): Promise<ThumbCacheEntry | null> {
  try {
    await execFileAsync(cmd, args, {
      timeout: THUMB_GEN_TIMEOUT_MS,
      maxBuffer: THUMB_ENCODER_MAX_STDIO_BYTES,
      windowsHide: true,
    });
    const thumbBuf = await readFile(tmpOut);
    if (thumbBuf.length > 0 && thumbBuf.length < origSize) {
      return {
        base64: thumbBuf.toString("base64"),
        mime,
        bytes: thumbBuf.length,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    await unlink(tmpOut).catch(() => {});
  }
}

async function encodeThumbnailOnDisk(
  real: string,
  origSize: number,
  maxPx: number,
): Promise<ThumbCacheEntry | null> {
  const uniqueId = () => `hp-thumb-${process.pid}-${randomBytes(THUMB_TMP_ID_BYTES).toString("hex")}`;
  if (process.platform === "darwin") {
    const sipsOut = join(tmpdir(), `${uniqueId()}.jpg`);
    const sipsEntry = await runThumbEncoder(
      "/usr/bin/sips",
      [
        "-Z",
        String(maxPx),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(THUMB_JPEG_QUALITY),
        real,
        "--out",
        sipsOut,
      ],
      sipsOut,
      "image/jpeg",
      origSize,
    );
    if (sipsEntry) return sipsEntry;
  }

  const webpOut = join(tmpdir(), `${uniqueId()}.webp`);
  const webpEntry = await runThumbEncoder(
    "cwebp",
    ["-quiet", "-q", String(THUMB_WEBP_QUALITY), "-resize", String(maxPx), "0", real, "-o", webpOut],
    webpOut,
    "image/webp",
    origSize,
  );
  if (webpEntry) return webpEntry;

  const ffmpegOut = join(tmpdir(), `${uniqueId()}.jpg`);
  return await runThumbEncoder(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-i",
      real,
      "-vf",
      `scale='min(${maxPx},iw)':-2`,
      "-frames:v",
      "1",
      "-q:v",
      String(THUMB_FFMPEG_QV),
      ffmpegOut,
    ],
    ffmpegOut,
    "image/jpeg",
    origSize,
  );
}

async function getOrGenerateThumbnail(
  real: string,
  size: number,
  mtime: number,
  maxPx: number,
): Promise<ThumbCacheEntry | null> {
  const cacheKey = `${real}\0${size}\0${mtime}\0${maxPx}`;
  const cached = getThumbFromCache(cacheKey);
  if (cached) return cached;

  const pending = thumbInFlight.get(cacheKey);
  if (pending) return await pending;

  const task = withThumbGenSlot(async () => {
    thumbEncodeCount += 1;
    const generated = await encodeThumbnailOnDisk(real, size, maxPx);
    if (generated) {
      putThumbInCache(cacheKey, generated);
    }
    return generated;
  }).finally(() => {
    if (thumbInFlight.get(cacheKey) === task) {
      thumbInFlight.delete(cacheKey);
    }
  });

  thumbInFlight.set(cacheKey, task);
  return await task;
}

const LANGUAGE: Record<string, string> = {
  ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "jsx",
  py: "py", rs: "rs", go: "go", java: "java", kt: "kt", kts: "kt", swift: "swift", c: "c", h: "c",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", cs: "cs", rb: "rb", php: "php", lua: "lua",
  sh: "sh", bash: "sh", zsh: "sh", fish: "sh", ps1: "ps1", bat: "bat", cmd: "bat",
  md: "md", markdown: "md", json: "json", jsonc: "json", json5: "json", jsonl: "json", ndjson: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "ini", xml: "xml", html: "html", htm: "html", css: "css", scss: "scss", less: "less",
  sql: "sql", vue: "vue", svelte: "svelte", ets: "ts", dart: "dart", gradle: "gradle", svg: "xml", csv: "csv", tsv: "csv", psv: "csv", txt: "text", log: "text",
};

const LANGUAGE_BY_NAME: Record<string, string> = { dockerfile: "dockerfile", makefile: "makefile", "cmakelists.txt": "cmake" };

const SNIFF_BYTES = 8192;

export interface FilesOptions {
  /** Folders whose contents are never shown (this computer's herdr-pocket settings, with its token). */
  privateDirs?: string[];
  /** Additional trusted base folders (e.g. ~/.local/state/herdr-core) readable by absolute/`~` path. */
  extraRoots?: string[];
}

export function inside(root: string, p: string): boolean {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

function clamp(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : dflt;
  return Math.min(hi, Math.max(lo, n));
}

export function isPrivateName(name: string): boolean {
  return PRIVATE_NAME.test(name);
}

/**
 * True when any path contains a `.agents` segment followed by a `credentials` segment
 * (e.g. `~/.agents/credentials` or `~/.agents/<profile>/credentials`), regardless of OS or username.
 */
export function isPrivateAgentCredentialsPath(p: string): boolean {
  const segs = p.split(/[\\/]+/).filter(Boolean);
  let sawAgents = false;
  for (const seg of segs) {
    const low = seg.toLowerCase();
    if (low === ".agents") {
      sawAgents = true;
    } else if (sawAgents && low === "credentials") {
      return true;
    }
  }
  return false;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || (sep === "\\" && p.startsWith("~\\"))) return join(homedir(), p.slice(2));
  return p;
}

/** Real location of `rel` inside `root` (or `o.extraRoots`), refusing anything outside or private. */
export async function resolveInside(root: string | undefined, rel: unknown, o: FilesOptions = {}): Promise<{ realRoot: string; real: string; rel: string }> {
  if (rel !== undefined && typeof rel !== "string") throw new FilesError("bad_request", "path 要是文字");
  const raw = (rel ?? "").replace(/\\/g, "/");
  if (raw.length > 4096 || raw.includes("\0")) throw new FilesError("bad_request", "路径不对");

  const hasExtraRoots = Boolean(o.extraRoots?.length);
  const looksAbsOrHome = raw.startsWith("/") || raw === "~" || raw.startsWith("~/") || /^[A-Za-z]:/.test(raw);
  if (looksAbsOrHome && !hasExtraRoots) {
    throw new FilesError("bad_request", "路径要相对于 agent 的工作目录");
  }

  let realRoot: string | null = null;
  if (root && isAbsolute(root)) {
    realRoot = await realpath(root).catch(() => null);
  }
  if (!realRoot && !hasExtraRoots) {
    throw new FilesError("not_found", !root || !isAbsolute(root) ? "这个 agent 没有工作目录" : "agent 的工作目录已经不在了");
  }

  const resolvedExtras: string[] = [];
  for (const extra of o.extraRoots ?? []) {
    if (!extra) continue;
    const expanded = expandHome(extra);
    if (!isAbsolute(expanded)) continue;
    const realExtra = await realpath(expanded).catch(() => null);
    if (realExtra) resolvedExtras.push(realExtra);
  }

  if (looksAbsOrHome) {
    const candidate = expandHome(raw);
    if (!isAbsolute(candidate)) throw new FilesError("bad_request", "路径要相对于 agent 的工作目录");
    if (isPrivateAgentCredentialsPath(candidate)) {
      throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
    }
    let real: string;
    try {
      real = await realpath(candidate);
    } catch {
      throw new FilesError("not_found", "没有这个文件或目录");
    }
    const allowedRoots = [...(realRoot ? [realRoot] : []), ...resolvedExtras];
    const matchedRoot = allowedRoots.find((base) => inside(base, real));
    if (!matchedRoot) throw new FilesError("forbidden", "不能看工作目录以外的文件");
    const relFromRoot = relative(matchedRoot, real).split(sep).filter(Boolean);
    if (relFromRoot.some(isPrivateName) || isPrivateName(basename(real)) || isPrivateAgentCredentialsPath(real)) {
      throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
    }
    for (const dir of o.privateDirs ?? []) {
      const realDir = await realpath(dir).catch(() => dir);
      if (inside(realDir, real)) throw new FilesError("forbidden", "这是 herdr-pocket 自己的设置目录，不在这里显示");
    }
    return { realRoot: matchedRoot, real, rel: relFromRoot.join("/") || basename(real) };
  }

  if (!root || !isAbsolute(root)) throw new FilesError("not_found", "这个 agent 没有工作目录");
  if (!realRoot) throw new FilesError("not_found", "agent 的工作目录已经不在了");

  const parts = raw.split("/").filter((p) => p && p !== ".");
  if (parts.includes("..")) {
    if (resolvedExtras.length > 0) {
      const parentCandidate = resolve(realRoot, raw);
      if (isPrivateAgentCredentialsPath(parentCandidate)) {
        throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
      }
      const parentReal = await realpath(parentCandidate).catch(() => null);
      if (parentReal) {
        const allowedRoots = [realRoot, ...resolvedExtras];
        const matchedParentRoot = allowedRoots.find((base) => inside(base, parentReal));
        if (matchedParentRoot) {
          const relFromRoot = relative(matchedParentRoot, parentReal).split(sep).filter(Boolean);
          if (
            relFromRoot.some(isPrivateName) ||
            isPrivateName(basename(parentReal)) ||
            isPrivateAgentCredentialsPath(parentReal)
          ) {
            throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
          }
          for (const dir of o.privateDirs ?? []) {
            const realDir = await realpath(dir).catch(() => dir);
            if (inside(realDir, parentReal)) {
              throw new FilesError("forbidden", "这是 herdr-pocket 自己的设置目录，不在这里显示");
            }
          }
          return {
            realRoot: matchedParentRoot,
            real: parentReal,
            rel: relFromRoot.join("/") || basename(parentReal),
          };
        }
      }
    }
    throw new FilesError("forbidden", "不能看工作目录以外的文件");
  }
  if (parts.some(isPrivateName) || isPrivateAgentCredentialsPath(parts.join("/"))) {
    throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
  }
  let real: string;
  try {
    real = await realpath(join(realRoot, ...parts));
  } catch {
    throw new FilesError("not_found", "没有这个文件或目录");
  }
  const matchedExtra = !inside(realRoot, real) ? resolvedExtras.find((base) => inside(base, real)) : undefined;
  if (!inside(realRoot, real) && !matchedExtra) {
    throw new FilesError("forbidden", "这个链接指向工作目录以外，不能打开");
  }
  const effectiveRoot = matchedExtra ?? realRoot;
  const realParts = relative(effectiveRoot, real).split(sep).filter(Boolean);
  if (
    realParts.some(isPrivateName) ||
    (real !== realRoot && isPrivateName(basename(real))) ||
    isPrivateAgentCredentialsPath(real)
  ) {
    throw new FilesError("forbidden", "这个文件可能存有密钥，不在这里显示");
  }
  for (const dir of o.privateDirs ?? []) {
    const realDir = await realpath(dir).catch(() => dir);
    if (inside(realDir, real)) throw new FilesError("forbidden", "这是 herdr-pocket 自己的设置目录，不在这里显示");
  }
  return { realRoot: matchedExtra ?? realRoot, real, rel: matchedExtra ? (relative(matchedExtra, real).split(sep).join("/") || basename(real)) : parts.join("/") };
}

const IGNORED_WORKSPACE_DIRS = new Set(FILES_IGNORED);
const SECONDARY_OUTPUT_DIRS = new Set([".works", "dist", "build", "out"]);
const WORKSPACE_SUFFIX_MAX_DEPTH = 8;
const WORKSPACE_SUFFIX_MAX_ENTRIES = 12_000;
const SECONDARY_OUTPUT_PASS_MAX_ENTRIES = 4_000;
const ARTIFACT_SEARCH_MAX_DEPTH = 6;
const ARTIFACT_RECENT_SUBDIR_CAP = 64;
const ARTIFACT_SEARCH_MAX_ENTRIES = 12_000;
const GIT_WORKTREE_ANCESTOR_MAX_DEPTH = 16;
const GIT_SIBLING_WORKTREE_CAP = 64;

/**
 * Zero-subprocess sibling git worktree discovery (<1ms): parses `.git` (file or dir)
 * and `<git-common-dir>/worktrees/<name>/gitdir` to locate main + sibling worktree roots.
 */
export async function discoverSiblingGitWorktrees(realRoot: string): Promise<string[]> {
  let cur = realRoot;
  let gitCommonDir: string | null = null;
  let mainRoot: string | null = null;

  for (let depth = 0; depth < GIT_WORKTREE_ANCESTOR_MAX_DEPTH; depth += 1) {
    const dotGit = join(cur, ".git");
    const st = await stat(dotGit).catch(() => null);
    if (st?.isDirectory()) {
      gitCommonDir = await realpath(dotGit).catch(() => dotGit);
      mainRoot = await realpath(cur).catch(() => cur);
      break;
    }
    if (st?.isFile()) {
      const content = await readFile(dotGit, "utf8").catch(() => "");
      const gitdirLine = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith("gitdir:"));
      if (gitdirLine) {
        const rawGd = gitdirLine.slice("gitdir:".length).trim();
        if (rawGd) {
          const wtGitDir = isAbsolute(rawGd) ? rawGd : resolve(cur, rawGd);
          const wtGitCanon = await realpath(wtGitDir).catch(() => wtGitDir);
          const commondirRaw = await readFile(join(wtGitCanon, "commondir"), "utf8").catch(() => "");
          let common: string | null = null;
          if (commondirRaw.trim()) {
            const p = commondirRaw.trim();
            const joined = isAbsolute(p) ? p : resolve(wtGitCanon, p);
            common = await realpath(joined).catch(() => joined);
          } else if (basename(dirname(wtGitCanon)) === "worktrees") {
            common = dirname(dirname(wtGitCanon));
          }
          if (common) {
            gitCommonDir = common;
            mainRoot = await realpath(dirname(common)).catch(() => null);
          }
        }
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const out: string[] = [];
  const seen = new Set<string>([realRoot]);
  const pushUnique = (cand: string | null) => {
    if (!cand || seen.has(cand) || out.length >= GIT_SIBLING_WORKTREE_CAP) return;
    seen.add(cand);
    out.push(cand);
  };

  pushUnique(mainRoot);

  if (gitCommonDir) {
    const worktreesDir = join(gitCommonDir, "worktrees");
    const dirents = await readdir(worktreesDir, { withFileTypes: true }).catch(() => null);
    if (dirents) {
      for (const d of dirents) {
        if (out.length >= GIT_SIBLING_WORKTREE_CAP) break;
        if (!d.isDirectory()) continue;
        const rawGd = await readFile(join(worktreesDir, d.name, "gitdir"), "utf8").catch(() => "");
        const trimmed = rawGd.trim();
        if (!trimmed) continue;
        const dotGitPath = isAbsolute(trimmed) ? trimmed : resolve(join(worktreesDir, d.name), trimmed);
        const wtRoot = dirname(dotGitPath);
        const realWt = await realpath(wtRoot).catch(() => null);
        if (!realWt) continue;
        const wtSt = await stat(realWt).catch(() => null);
        if (wtSt?.isDirectory()) pushUnique(realWt);
      }
    }
  }

  return out;
}

async function findWorkspaceFileBySuffix(
  realRoot: string,
  rawRel: string,
  o: FilesOptions = {},
  allowOutputDirs = false,
): Promise<{ realRoot: string; real: string; rel: string } | null> {
  if (!rawRel || rawRel.length > 4096 || rawRel.includes("\0")) return null;
  const parts = rawRel.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.includes("..") || parts.some(isPrivateName)) return null;
  const cleanSuffix = parts.join("/");
  const lowerSuffix = cleanSuffix.toLowerCase();
  const allowHiddenDirs = parts[0]!.startsWith(".") || allowOutputDirs;
  const realPrivates = await Promise.all((o.privateDirs ?? []).map((dir) => realpath(dir).catch(() => dir)));

  let exactBest: { depth: number; rel: string; real: string } | null = null;
  let ciBest: { depth: number; rel: string; real: string } | null = null;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: realRoot, relPrefix: "", depth: 0 }];
  const maxDepth = WORKSPACE_SUFFIX_MAX_DEPTH;
  const maxEntries = allowOutputDirs ? SECONDARY_OUTPUT_PASS_MAX_ENTRIES : WORKSPACE_SUFFIX_MAX_ENTRIES;
  let visited = 0;

  while (queue.length > 0 && visited < maxEntries) {
    const cur = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      visited += 1;
      if (visited > maxEntries) break;
      if (isPrivateName(d.name)) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${d.name}` : d.name;
      const full = join(cur.dir, d.name);
      if (d.isDirectory()) {
        if (cur.depth + 1 >= maxDepth) continue;
        if (IGNORED_WORKSPACE_DIRS.has(d.name) && !(allowOutputDirs && SECONDARY_OUTPUT_DIRS.has(d.name))) continue;
        if (!allowHiddenDirs && d.name.startsWith(".")) continue;
        if (allowOutputDirs && d.name.startsWith(".") && !SECONDARY_OUTPUT_DIRS.has(d.name) && !parts[0]!.startsWith(".")) {
          continue;
        }
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
        continue;
      }
      if (!d.isFile()) continue;
      const relLower = rel.toLowerCase();
      const isExact = rel === cleanSuffix || rel.endsWith(`/${cleanSuffix}`);
      const isCi = isExact || relLower === lowerSuffix || relLower.endsWith(`/${lowerSuffix}`);
      if (!isExact && !isCi) continue;
      const real = await realpath(full).catch(() => null);
      if (!real || !inside(realRoot, real)) continue;
      const realParts = relative(realRoot, real).split(sep).filter(Boolean);
      if (realParts.some(isPrivateName) || isPrivateAgentCredentialsPath(real)) continue;
      if (realPrivates.some((dir) => inside(dir, real))) continue;
      const depth = rel.split("/").length - 1;
      if (isExact) {
        if (!exactBest || depth < exactBest.depth || (depth === exactBest.depth && byName(rel, exactBest.rel) < 0)) {
          exactBest = { depth, rel, real };
        }
      } else {
        if (!ciBest || depth < ciBest.depth || (depth === ciBest.depth && byName(rel, ciBest.rel) < 0)) {
          ciBest = { depth, rel, real };
        }
      }
    }
  }

  const pick = exactBest ?? ciBest;
  return pick ? { realRoot, real: pick.real, rel: pick.rel } : null;
}

const SMART_RESOLVE_CACHE_TTL_MS = 30_000;
const SMART_RESOLVE_CACHE_MAX = 256;
/** Negative-result TTL (ms) so missing/bare filenames never repeat expensive BFS walks on re-render. */
export const SMART_RESOLVE_MISS_TTL_MS = 15_000;
/** Maximum negative-result entries held in hostd LRU memory. */
export const SMART_RESOLVE_MISS_MAX = 256;
const smartResolveCache = new Map<string, { at: number; hit: { realRoot: string; real: string; rel: string } }>();
const smartResolveMissCache = new Map<string, number>();
const smartResolveInFlight = new Map<string, Promise<{ realRoot: string; real: string; rel: string }>>();
let smartResolveScanCount = 0;

/** Clears smartResolve positive and negative caches plus test counters (for deterministic unit tests). */
export function clearSmartResolveCachesForTest(): void {
  smartResolveCache.clear();
  smartResolveMissCache.clear();
  smartResolveScanCount = 0;
}

/** Exposes smartResolve cache/scan metrics for deterministic regression tests. */
export function getSmartResolveStatsForTest(): {
  hitCacheSize: number;
  missCacheSize: number;
  inFlightSize: number;
  scanCount: number;
} {
  return {
    hitCacheSize: smartResolveCache.size,
    missCacheSize: smartResolveMissCache.size,
    inFlightSize: smartResolveInFlight.size,
    scanCount: smartResolveScanCount,
  };
}

function putSmartResolveMiss(key: string): void {
  if (smartResolveMissCache.has(key)) {
    smartResolveMissCache.delete(key);
  } else if (smartResolveMissCache.size >= SMART_RESOLVE_MISS_MAX) {
    const oldest = smartResolveMissCache.keys().next().value;
    if (oldest !== undefined) smartResolveMissCache.delete(oldest);
  }
  smartResolveMissCache.set(key, Date.now());
}

const TWO_SLASH_FILE_URI_ROOTS = [
  "Users/",
  "home/",
  "var/",
  "tmp/",
  "private/",
  "opt/",
  "etc/",
  "Volumes/",
  "mnt/",
  "srv/",
  "data/",
  "workspace/",
] as const;

function endsWithFileExtHint(s: string): boolean {
  const base = s.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  const ext = base.slice(dot + 1);
  return /^[A-Za-z0-9_-]{1,12}$/.test(ext);
}

/**
 * Strips accidental quotes, brackets, zero-width spaces, embedded hard-wrap newlines,
 * `file://` schemes (including 2-slash `file://Users/...` and `file:///~/...`),
 * `#L12-L20` / `:12-20` / `(12,4)` / `#anchor` / `?query` suffixes, and trailing CJK/ASCII punctuation.
 */
export function sanitizeRequestedFilePath(raw: string): string {
  let clean = raw
    .replace(/[\u200B\u200C\uFEFF]/g, "")
    .replace(/[\r\n]+/g, "")
    .trim()
    .replace(/^[<"'`\u201c\u2018]+|[>"'`\u201d\u2019,;!?，。！？；：、）】》」』]+$/g, "");
  if (/^file:\/\//i.test(clean)) {
    clean = clean.slice("file://".length);
    if (/^localhost\//i.test(clean)) clean = clean.slice("localhost".length);
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // keep raw path if percent-encoding is malformed
    }
    if (clean === "/~" || clean.startsWith("/~/")) {
      clean = clean.slice(1);
    } else if (!clean.startsWith("/") && !clean.startsWith("~")) {
      if (TWO_SLASH_FILE_URI_ROOTS.some((p) => clean.startsWith(p))) {
        clean = `/${clean}`;
      }
    }
    if (/^\/[A-Za-z]:(?:\/|\\|$)/.test(clean)) {
      clean = clean.slice(1);
    }
  }
  // Strip `#L10`, `#L10-L20`, `#L10C5-L20C10`
  clean = clean.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");
  // Strip `#anchor` and `?query` when preceded by a file extension (works on both file:// and plain paths)
  const hashIdx = clean.lastIndexOf("#");
  if (hashIdx > 0 && endsWithFileExtHint(clean.slice(0, hashIdx))) {
    clean = clean.slice(0, hashIdx);
  }
  const queryIdx = clean.lastIndexOf("?");
  if (queryIdx > 0 && endsWithFileExtHint(clean.slice(0, queryIdx))) {
    clean = clean.slice(0, queryIdx);
  }
  // Strip `(line)` or `(line,col)` when preceded by a path or file extension
  const parenLoc = /\((\d+)(?:,\s*\d+)?\)$/.exec(clean);
  if (parenLoc) {
    const prefix = clean.slice(0, parenLoc.index);
    if (prefix && (endsWithFileExtHint(prefix) || prefix.includes("/"))) {
      clean = prefix;
    }
  }
  // Strip `:line`, `:line:col`, `:line-endLine`, `:line:col-endLine` (never strip Windows `C:`)
  const colon = /:(\d+)(?::\d+|-\d+)?(?:-\d+)?$/.exec(clean);
  if (colon) {
    const prefix = clean.slice(0, colon.index);
    if (prefix && !/^[A-Za-z]$/.test(prefix)) clean = prefix;
  }
  // Strip trailing sentence period only when the remaining text already ends with a file extension (e.g. `foo.ts.`)
  while (clean.endsWith(".") && clean.length > 2 && endsWithFileExtHint(clean.slice(0, -1))) {
    clean = clean.slice(0, -1);
  }
  return clean.trim();
}

function defaultAgentArtifactRoots(): string[] {
  const home = homedir();
  const candidates = [
    join(home, ".local", "state", "herdr-pocket", "files"),
    join(home, ".local", "state", "herdr-pocket", "attachments"),
    join(home, ".local", "state", "herdr-core", "default", "files"),
    join(home, ".local", "state", "herdr-core"),
    join(home, ".gemini", "antigravity-cli", "brain"),
    join(home, ".gemini", "antigravity", "brain"),
    join(home, ".claude"),
    join(home, ".codex"),
  ];
  return candidates;
}

async function searchArtifactRootsBySuffix(
  artifactRoots: string[],
  allowedRealRoots: string[],
  suffixes: string[],
  realPrivates: string[],
): Promise<{ realRoot: string; real: string; rel: string } | null> {
  const cleanSuffixes = [...new Set(suffixes.map((s) => s.replace(/\\/g, "/").replace(/^\/+/, "")).filter(Boolean))];
  if (!cleanSuffixes.length) return null;

  // Tier 2A: O(1) direct join probe across known artifact roots (instant <1ms for `<uuid>/<file>`).
  for (const base of artifactRoots) {
    const realBase = await realpath(base).catch(() => null);
    if (!realBase) continue;
    const allowedParent = allowedRealRoots.find((r) => inside(r, realBase));
    if (!allowedParent) continue;
    for (const sfx of cleanSuffixes) {
      const parts = sfx.split("/").filter((p) => p && p !== ".");
      if (!parts.length || parts.includes("..") || parts.some(isPrivateName)) continue;
      const real = await realpath(join(realBase, ...parts)).catch(() => null);
      if (!real || !inside(allowedParent, real)) continue;
      const st = await stat(real).catch(() => null);
      if (!st?.isFile()) continue;
      const relParts = relative(allowedParent, real).split(sep).filter(Boolean);
      if (relParts.some(isPrivateName) || isPrivateName(basename(real)) || isPrivateAgentCredentialsPath(real)) continue;
      if (realPrivates.some((dir) => inside(dir, real))) continue;
      return { realRoot: allowedParent, real, rel: relParts.join("/") || basename(real) };
    }
  }

  // Tier 2B: Bounded depth-6 BFS in artifact/brain dirs, sorting depth-0 subdirs by `mtime DESC` (top 64 first).
  const lowerSuffixes = cleanSuffixes.map((s) => s.toLowerCase());
  let best: { priority: number; mtimeMs: number; realRoot: string; real: string; rel: string } | null = null;
  for (const base of artifactRoots) {
    const realBase = await realpath(base).catch(() => null);
    if (!realBase) continue;
    const allowedParent = allowedRealRoots.find((r) => inside(r, realBase));
    if (!allowedParent) continue;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: realBase, depth: 0 }];
    let visited = 0;
    while (queue.length > 0 && visited < ARTIFACT_SEARCH_MAX_ENTRIES) {
      const cur = queue.shift()!;
      const dirents = await readdir(cur.dir, { withFileTypes: true }).catch(() => null);
      if (!dirents) continue;
      const topSubdirs: string[] = [];
      for (const d of dirents) {
        visited += 1;
        if (visited > ARTIFACT_SEARCH_MAX_ENTRIES) break;
        if (isPrivateName(d.name) || d.name === ".system_generated" || IGNORED_WORKSPACE_DIRS.has(d.name)) continue;
        const full = join(cur.dir, d.name);
        if (d.isDirectory()) {
          if (cur.depth + 1 <= ARTIFACT_SEARCH_MAX_DEPTH) {
            if (cur.depth === 0) {
              topSubdirs.push(full);
            } else {
              queue.push({ dir: full, depth: cur.depth + 1 });
            }
          }
          continue;
        }
        if (!d.isFile()) continue;
        const fullNorm = full.replace(/\\/g, "/").toLowerCase();
        let matchedPriority = -1;
        for (let si = 0; si < lowerSuffixes.length; si++) {
          const ls = lowerSuffixes[si]!;
          if (fullNorm === ls || fullNorm.endsWith(`/${ls}`)) {
            matchedPriority = si;
            break;
          }
        }
        if (matchedPriority < 0) continue;
        const real = await realpath(full).catch(() => null);
        if (!real || !inside(allowedParent, real)) continue;
        const relParts = relative(allowedParent, real).split(sep).filter(Boolean);
        if (relParts.some(isPrivateName) || isPrivateName(basename(real)) || isPrivateAgentCredentialsPath(real)) continue;
        if (realPrivates.some((dir) => inside(dir, real))) continue;
        const st = await stat(real).catch(() => null);
        if (!st?.isFile()) continue;
        if (!best || matchedPriority < best.priority || (matchedPriority === best.priority && st.mtimeMs > best.mtimeMs)) {
          best = {
            priority: matchedPriority,
            mtimeMs: st.mtimeMs,
            realRoot: allowedParent,
            real,
            rel: relParts.join("/") || basename(real),
          };
        }
      }
      if (cur.depth === 0 && topSubdirs.length > 0) {
        const ranked = await boundedMap(topSubdirs, FS_READ_WIDTH, async (subDir) => {
          const st = await stat(subDir).catch(() => null);
          return { dir: subDir, mtimeMs: st?.mtimeMs ?? 0 };
        });
        ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of ranked.slice(0, ARTIFACT_RECENT_SUBDIR_CAP)) {
          queue.push({ dir: item.dir, depth: 1 });
        }
      }
    }
  }
  return best ? { realRoot: best.realRoot, real: best.real, rel: best.rel } : null;
}

/**
 * Smart, fast, security-preserving file locator:
 * 1) Sanitizes stray quotes/newlines/`file://` schemes (including 2-slash & `/~/`).
 * 2) Tries exact `resolveInside` (O(1)) + non-`file://` percent-decode fallback.
 * 3) Probes O(1) direct joins across `root` and sibling git worktrees.
 * 4) Probes known Agent artifact/brain roots (O(1) direct join, then depth<=6 mtime-DESC top-64 search).
 * 5) Falls back to workspace & sibling-worktree suffix matching, plus bounded `.works/dist/build/out` pass.
 * Always enforces `PRIVATE_NAME`, `.agents/.../credentials`, and `privateDirs` boundaries.
 */
export async function smartResolveFile(
  root: string | undefined,
  rawPath: string,
  o: FilesOptions = {},
): Promise<{ realRoot: string; real: string; rel: string }> {
  const clean = sanitizeRequestedFilePath(rawPath);
  if (!clean) throw new FilesError("bad_request", "需要 path");

  // Try rawPath literally first when it differs from `clean` (preserves literal `#`/`?`/`%20` filenames on disk).
  if (rawPath.trim() && rawPath.trim() !== clean) {
    const literalHit = await resolveInside(root, rawPath.trim(), o).catch(() => null);
    if (literalHit) return literalHit;
  }

  try {
    return await resolveInside(root, clean, o);
  } catch (err) {
    if (!(err instanceof FilesError) || err.code !== "not_found") {
      throw err;
    }

    // Fallback for pre-stripped percent-encoded paths without `file://` scheme (while literal `%` was tried above).
    let decodedClean = clean;
    if (clean.includes("%")) {
      try {
        decodedClean = decodeURIComponent(clean);
      } catch {
        // malformed percent sequence -> leave unchanged
      }
      if (decodedClean !== clean) {
        const decHit = await resolveInside(root, decodedClean, o).catch(() => null);
        if (decHit) return decHit;
      }
    }

    const realRoot = root && isAbsolute(root) ? await realpath(root).catch(() => null) : null;
    const resolvedExtras: string[] = [];
    for (const extra of o.extraRoots ?? []) {
      if (!extra) continue;
      const expanded = expandHome(extra);
      if (!isAbsolute(expanded)) continue;
      const r = await realpath(expanded).catch(() => null);
      if (r) resolvedExtras.push(r);
    }
    const siblingWorktrees = realRoot ? await discoverSiblingGitWorktrees(realRoot) : [];
    const allowedRoots = [...(realRoot ? [realRoot] : []), ...siblingWorktrees, ...resolvedExtras];
    const realPrivates = await Promise.all((o.privateDirs ?? []).map((dir) => realpath(dir).catch(() => dir)));

    // EB-15: include privateDirs in cacheKey and re-verify realpath/inside/PRIVATE_NAME/privateDirs on every cache hit.
    const cacheKey = `${root ?? ""}\0${clean}\0${(o.extraRoots ?? []).join("|")}\0${(o.privateDirs ?? []).join("|")}`;
    const cached = smartResolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SMART_RESOLVE_CACHE_TTL_MS) {
      const currentReal = await realpath(cached.hit.real).catch(() => null);
      if (currentReal) {
        const matchedRoot = allowedRoots.find((base) => inside(base, currentReal));
        const relParts = matchedRoot ? relative(matchedRoot, currentReal).split(sep).filter(Boolean) : [];
        const isPrivate =
          !matchedRoot ||
          relParts.some(isPrivateName) ||
          isPrivateName(basename(currentReal)) ||
          isPrivateAgentCredentialsPath(currentReal) ||
          realPrivates.some((dir) => inside(dir, currentReal));
        if (isPrivate) {
          smartResolveCache.delete(cacheKey);
          throw new FilesError("forbidden", "不能看工作目录以外或受保护的文件");
        }
        const stillThere = await stat(currentReal).catch(() => null);
        if (stillThere?.isFile()) {
          return { realRoot: matchedRoot, real: currentReal, rel: cached.hit.rel };
        }
      }
      smartResolveCache.delete(cacheKey);
    }

    const missedAt = smartResolveMissCache.get(cacheKey);
    if (missedAt !== undefined) {
      if (Date.now() - missedAt < SMART_RESOLVE_MISS_TTL_MS) {
        smartResolveMissCache.delete(cacheKey);
        smartResolveMissCache.set(cacheKey, missedAt);
        throw err;
      }
      smartResolveMissCache.delete(cacheKey);
    }

    const pending = smartResolveInFlight.get(cacheKey);
    if (pending) {
      return await pending;
    }

    const rawNorm = decodedClean.replace(/\\/g, "/");
    const rootNorm = root?.replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
    const realRootNorm = realRoot?.replace(/\\/g, "/").replace(/\/+$/, "") ?? "";

    // Build prioritized suffix candidates from most specific to basename (include both decoded and raw if distinct).
    const candidates: string[] = [];
    const pushCandidatesFor = (normStr: string) => {
      if (rootNorm && normStr.startsWith(`${rootNorm}/`)) candidates.push(normStr.slice(rootNorm.length + 1));
      if (realRootNorm && normStr.startsWith(`${realRootNorm}/`)) candidates.push(normStr.slice(realRootNorm.length + 1));
      if (!/^(\/|~\/|~|[A-Za-z]:)/.test(normStr)) {
        candidates.push(normStr.replace(/^\.\//, ""));
      }
      const segments = normStr.split("/").filter((p) => p && p !== "." && p !== "..");
      if (segments.length >= 4) candidates.push(segments.slice(-4).join("/"));
      if (segments.length >= 3) candidates.push(segments.slice(-3).join("/"));
      if (segments.length >= 2) candidates.push(segments.slice(-2).join("/"));
      if (segments.length >= 1) candidates.push(segments[segments.length - 1]!);
    };
    pushCandidatesFor(rawNorm);
    const origNorm = clean.replace(/\\/g, "/");
    if (origNorm !== rawNorm) pushCandidatesFor(origNorm);

    const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
    const putCache = (hit: { realRoot: string; real: string; rel: string }) => {
      smartResolveMissCache.delete(cacheKey);
      if (smartResolveCache.size >= SMART_RESOLVE_CACHE_MAX) {
        const oldest = smartResolveCache.keys().next().value;
        if (oldest) smartResolveCache.delete(oldest);
      }
      smartResolveCache.set(cacheKey, { at: Date.now(), hit });
      return hit;
    };

    const runSearch = (async () => {
      smartResolveScanCount += 1;

      const worktreeRoots = [...(realRoot ? [realRoot] : []), ...siblingWorktrees];

      // Fast path 0: O(1) direct join probe across workspace root and sibling git worktrees.
      for (const base of worktreeRoots) {
        for (const sfx of uniqueCandidates) {
          const parts = sfx.split("/").filter((p) => p && p !== ".");
          if (!parts.length || parts.includes("..") || parts.some(isPrivateName)) continue;
          const real = await realpath(join(base, ...parts)).catch(() => null);
          if (!real || !inside(base, real)) continue;
          const st = await stat(real).catch(() => null);
          if (!st?.isFile()) continue;
          const relParts = relative(base, real).split(sep).filter(Boolean);
          if (relParts.some(isPrivateName) || isPrivateName(basename(real)) || isPrivateAgentCredentialsPath(real)) continue;
          if (realPrivates.some((dir) => inside(dir, real))) continue;
          return putCache({ realRoot: base, real, rel: relParts.join("/") || basename(real) });
        }
      }

      // Fast path 1: direct/depth-6 match in known agent artifact & brain directories (when covered by extraRoots).
      if (resolvedExtras.length > 0) {
        const artifactHit = await searchArtifactRootsBySuffix(
          [...defaultAgentArtifactRoots(), ...resolvedExtras.filter((r) => r !== homedir())],
          allowedRoots,
          uniqueCandidates,
          realPrivates,
        );
        if (artifactHit) return putCache(artifactHit);
      }

      // Fast path 2: primary workspace & sibling-worktree suffix search (skipping heavy ignored dirs).
      for (const base of worktreeRoots) {
        for (const sfx of uniqueCandidates) {
          const hit = await findWorkspaceFileBySuffix(base, sfx, o, false);
          if (hit) return putCache(hit);
        }
      }

      // Fast path 3: bounded secondary pass allowing `.works`, `dist`, `build`, `out` inside workspace & sibling worktrees.
      for (const base of worktreeRoots) {
        for (const sfx of uniqueCandidates) {
          const hit = await findWorkspaceFileBySuffix(base, sfx, o, true);
          if (hit) return putCache(hit);
        }
      }

      putSmartResolveMiss(cacheKey);
      throw err;
    })();

    smartResolveInFlight.set(cacheKey, runSearch);
    try {
      return await runSearch;
    } finally {
      if (smartResolveInFlight.get(cacheKey) === runSearch) {
        smartResolveInFlight.delete(cacheKey);
      }
    }
  }
}

// Portal preserves directory order on ties; the file browser breaks ties by code unit.
export const compareFileNames = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;
const byName = (a: string, b: string) => compareFileNames(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** Called after the listing's path and symlink checks. Keep unreadable entries without details. */
export async function readEntryMetadata(full: string, entry: FileEntry): Promise<FileEntry> {
  try {
    const info = await stat(full);
    entry.kind = info.isDirectory() ? "dir" : "file";
    if (entry.kind === "file") entry.size = info.size;
    entry.mtime = Math.round(info.mtimeMs);
  } catch {
    // The item may have disappeared since readdir.
  }
  return entry;
}

let listFilesScanCount = 0;

/** Exposes disk directory-scan count for deterministic single-flight stress tests. */
export function getListFilesScanCountForTest(): number {
  return listFilesScanCount;
}

/** Resets disk directory-scan count for deterministic single-flight stress tests. */
export function resetListFilesScanCountForTest(): void {
  listFilesScanCount = 0;
}

export async function listFiles(
  root: string | undefined,
  p: { path?: string; hidden?: boolean; all?: boolean; limit?: number },
  o: FilesOptions = {},
): Promise<RpcResult<"files.list">> {
  const { realRoot, real, rel } = await resolveInside(root, p.path, o);
  const st = await stat(real);
  if (!st.isDirectory()) throw new FilesError("bad_request", "这不是一个目录");
  const limit = clamp(p.limit, 1, FILES_LIMITS.listMax, FILES_LIMITS.list);
  let dirents;
  listFilesScanCount += 1;
  try {
    dirents = await readdir(real, { withFileTypes: true });
  } catch (e) {
    throw new FilesError("forbidden", `读不了这个目录（${(e as NodeJS.ErrnoException).code ?? "error"}）`);
  }
  const shown = dirents
    .filter((d) => d.isFile() || d.isDirectory() || d.isSymbolicLink())
    .map((d) => ({ d, ignored: FILES_IGNORED.includes(d.name), hidden: d.name.startsWith(".") }))
    // Heavy folders follow `all`, whatever their name; other dot files follow `hidden`.
    .filter((x) => (x.ignored ? !!p.all : !x.hidden || !!p.hidden))
    .sort((a, b) => Number(b.d.isDirectory()) - Number(a.d.isDirectory()) || byName(a.d.name, b.d.name));
  const entries = await boundedMap(shown.slice(0, limit), FS_READ_WIDTH, async ({ d, ignored, hidden }) => {
    const path = rel ? `${rel}/${d.name}` : d.name;
    const full = join(real, d.name);
    const e: FileEntry = { name: d.name, path, kind: d.isDirectory() ? "dir" : "file" };
    if (hidden) e.hidden = true;
    if (ignored) e.ignored = true;
    if (isPrivateName(d.name) || isPrivateAgentCredentialsPath(full)) e.private = true;
    if (d.isSymbolicLink()) {
      const target = await realpath(full).catch(() => undefined);
      if (!target || !inside(realRoot, target)) {
        e.kind = "link";
        return e;
      }
      e.symlink = true;
    }
    return readEntryMetadata(full, e);
  });
  await annotateEntriesGitStatus(realRoot, rel, entries).catch(() => {});
  return { root: realRoot, path: rel, entries, truncated: shown.length > limit };
}

/** Where a cut at `end` would split a UTF-8 character: the start of that character, else `end`. */
function utf8Cut(buf: Uint8Array, end: number): number {
  for (let i = end - 1; i >= Math.max(0, end - 4); i--) {
    const b = buf[i]!;
    if ((b & 0xc0) === 0x80) continue;
    const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + len > end ? i : end;
  }
  return end;
}

export async function readFileSlice(
  root: string | undefined,
  p: { path?: string; maxBytes?: number; offset?: number; encoding?: string; thumbnail?: boolean; thumbMaxPx?: number; allowDirectory?: boolean; ifNoneMatchVersion?: string; ifNoneMatchMtime?: number; ifNoneMatchSize?: number },
  o: FilesOptions = {},
): Promise<RpcResult<"files.read">> {
  if (typeof p.path !== "string" || !p.path) throw new FilesError("bad_request", "需要 path");
  let explicitEncoding: FileEncoding | null = null;
  if (p.encoding !== undefined) {
    if (typeof p.encoding !== "string" || !p.encoding.trim()) {
      throw new FilesError("bad_request", "encoding 参数无效");
    }
    const normalized = normalizeFileEncoding(p.encoding);
    if (!normalized) {
      throw new FilesError("bad_request", `不支持的文件编码：${p.encoding}`);
    }
    explicitEncoding = normalized;
  }
  const resolved = await smartResolveFile(root, p.path, o);
  const { realRoot, real, rel } = resolved;
  const st = await stat(real);
  if (st.isDirectory()) {
    if (!p.allowDirectory) {
      throw new FilesError("bad_request", "这是一个目录，用 files.list 看");
    }
    const listed = await listFiles(realRoot, { path: rel, limit: FILES_LIMITS.list }, o);
    return {
      path: rel,
      resolvedPath: real,
      size: 0,
      mtime: Math.round(st.mtimeMs),
      binary: false,
      kind: "dir",
      truncated: listed.truncated,
      offset: 0,
      bytes: 0,
      entries: listed.entries
        .filter((e) => !e.private)
        .map((e) => ({
          name: e.name,
          path: e.path,
          kind: e.kind,
          ...(e.size !== undefined ? { size: e.size } : {}),
          ...(e.mtime !== undefined ? { mtime: e.mtime } : {}),
        })),
    };
  }
  if (!st.isFile()) throw new FilesError("bad_request", "这不是普通文件");
  const size = st.size;
  const mtime = Math.round(st.mtimeMs);
  // At least 4 bytes, so one character of any length always fits.
  const maxBytes = clamp(p.maxBytes, 4, FILES_LIMITS.readMax, FILES_LIMITS.read);
  let offset = clamp(p.offset, 0, size, 0);
  const name = rel.split("/").pop() ?? "";
  const lowerName = name.toLowerCase();
  const ext = extname(name).slice(1).toLowerCase();
  // EB-15: guard map lookups with Object.hasOwn so extensions like `.constructor` / `.toString` never hit Object.prototype.
  const language =
    (Object.hasOwn(LANGUAGE, ext) ? LANGUAGE[ext] : undefined) ??
    (Object.hasOwn(LANGUAGE_BY_NAME, lowerName) ? LANGUAGE_BY_NAME[lowerName] : undefined);
  const imgMime = Object.hasOwn(IMAGE_MIME, ext) ? IMAGE_MIME[ext] : undefined;
  const mediaPre = !imgMime && Object.hasOwn(MEDIA_MIME, ext) ? MEDIA_MIME[ext] : undefined;
  let rawFh;
  try { rawFh = await open(real, "r"); } catch (e) { if (isMacDatalessError(e)) { triggerMacICloudDownload(real); throw new FilesError("not_found", ICLOUD_DATALESS_MESSAGE); } throw new FilesError("forbidden", `读不了这个文件（${(e as NodeJS.ErrnoException).code ?? "error"}）`); }
  try {
    const cond = await evaluateConditionalFileReadHandle(rawFh, real, st, p, { path: rel, resolvedPath: real, size, mtime, maxBytes, ...(language ? { language } : {}), binary: Boolean(imgMime || mediaPre), mime: imgMime ?? mediaPre?.mime, kind: imgMime ? "image" : mediaPre?.kind, isRichBinary: Boolean(imgMime || mediaPre || (Object.hasOwn(OFFICE_MIME, ext) && ext !== "doc" && ext !== "rtf" && ext !== "odt")) });
    if (cond.unchangedHit) return cond.unchangedHit;
    const fh = cond.readFh;
    const base = { path: rel, resolvedPath: real, size, mtime, ...(language ? { language } : {}), ...(cond.version ? { version: cond.version } : {}) };
    const mime = Object.hasOwn(IMAGE_MIME, ext) ? IMAGE_MIME[ext] : undefined;
    if (mime) {
      if (p.thumbnail === true) {
        if (mime !== "image/svg+xml" && size > THUMB_PASSTHROUGH_MAX_BYTES && size <= THUMB_SOURCE_MAX_BYTES) {
          const maxPx = clampThumbMaxPx(p.thumbMaxPx);
          const thumb = await getOrGenerateThumbnail(real, size, mtime, maxPx);
          if (thumb) {
            return {
              ...base,
              binary: true,
              kind: "image",
              truncated: false,
              offset: 0,
              bytes: thumb.bytes,
              mime: thumb.mime,
              base64: thumb.base64,
              thumbnail: true,
            };
          }
        }
        if (size > THUMB_FALLBACK_RAW_MAX_BYTES) {
          return {
            ...base,
            binary: true,
            kind: "image",
            truncated: true,
            offset: 0,
            bytes: 0,
            mime,
            thumbnail: false,
          };
        }
        const buf = Buffer.alloc(size);
        const bytesRead = await readHandleSlice(fh, real, buf, 0, size, 0);
        return {
          ...base,
          binary: true,
          kind: "image",
          truncated: false,
          offset: 0,
          bytes: bytesRead,
          mime,
          base64: buf.subarray(0, bytesRead).toString("base64"),
          thumbnail: false,
        };
      }
      if (size > FILES_LIMITS.image) return { ...base, binary: true, kind: "image", truncated: true, offset: 0, bytes: 0, mime };
      const buf = Buffer.alloc(size);
      const bytesRead = await readHandleSlice(fh, real, buf, 0, size, 0);
      return { ...base, binary: true, kind: "image", truncated: false, offset: 0, bytes: bytesRead, mime, base64: buf.subarray(0, bytesRead).toString("base64") };
    }
    const media = Object.hasOwn(MEDIA_MIME, ext) ? MEDIA_MIME[ext] : undefined;
    if (media) {
      if (size > MEDIA_MAX_BYTES) return { ...base, binary: true, kind: media.kind, truncated: true, offset: 0, bytes: 0, mime: media.mime };
      const buf = Buffer.alloc(size);
      const bytesRead = await readHandleSlice(fh, real, buf, 0, size, 0);
      return { ...base, binary: true, kind: media.kind, truncated: false, offset: 0, bytes: bytesRead, mime: media.mime, base64: buf.subarray(0, bytesRead).toString("base64") };
    }
    const office = Object.hasOwn(OFFICE_MIME, ext) ? OFFICE_MIME[ext] : undefined;
    if (office) {
      if (size > OFFICE_MAX_BYTES) return { ...base, binary: true, kind: office.kind, truncated: true, offset: 0, bytes: 0, mime: office.mime };
      const buf = Buffer.alloc(size);
      const bytesRead = await readHandleSlice(fh, real, buf, 0, size, 0);
      const slice = buf.subarray(0, bytesRead);
      let text: string | undefined;
      if (ext === "rtf" && !looksBinary(slice.subarray(0, Math.min(SNIFF_BYTES, slice.length)))) {
        const cap = Math.min(bytesRead, maxBytes);
        text = new TextDecoder("utf-8").decode(slice.subarray(0, utf8Cut(slice, cap)));
      }
      let previewHtml: string | undefined;
      if (process.platform === "darwin" && (ext === "doc" || ext === "rtf" || ext === "odt")) {
        try {
          const { stdout } = await execFileAsync("/usr/bin/textutil", ["-convert", "html", "-stdout", real], {
            timeout: 3500,
            maxBuffer: 8 * 1024 * 1024,
            encoding: "utf8",
          });
          if (typeof stdout === "string" && stdout.trim()) previewHtml = stdout;
        } catch {
          // Non-fatal: client falls back to pure-TS binary/RTF parser.
        }
      }
      return {
        ...base,
        binary: ext !== "rtf" || text === undefined,
        kind: office.kind,
        truncated: false,
        offset: 0,
        bytes: bytesRead,
        mime: office.mime,
        base64: slice.toString("base64"),
        ...(text !== undefined ? { text } : {}),
        ...(previewHtml !== undefined ? { previewHtml } : {}),
      };
    }
    const sniff = Buffer.alloc(Math.min(SNIFF_BYTES, size));
    const sniffed = await readHandleSlice(fh, real, sniff, 0, sniff.length, 0);
    const sniffSlice = sniff.subarray(0, sniffed);

    let activeEncoding: FileEncoding;
    let hasBom: boolean;
    if (explicitEncoding !== null) {
      if (explicitEncoding !== "utf-16le" && explicitEncoding !== "utf-16be" && sniffSlice.includes(0)) {
        return { ...base, binary: true, kind: "binary", truncated: false, offset: 0, bytes: 0 };
      }
      activeEncoding = explicitEncoding;
      hasBom =
        (activeEncoding === "utf-8-bom" && sniffed >= 3 && sniffSlice[0] === 0xef && sniffSlice[1] === 0xbb && sniffSlice[2] === 0xbf) ||
        (activeEncoding === "utf-16le" && sniffed >= 2 && sniffSlice[0] === 0xff && sniffSlice[1] === 0xfe) ||
        (activeEncoding === "utf-16be" && sniffed >= 2 && sniffSlice[0] === 0xfe && sniffSlice[1] === 0xff);
    } else {
      const detected = detectFileEncoding(sniffSlice, { isTruncatedSniff: sniffed < size, totalSize: size });
      if (detected.binary) {
        return { ...base, binary: true, kind: "binary", truncated: false, offset: 0, bytes: 0 };
      }
      activeEncoding = detected.encoding;
      hasBom = detected.bom;
    }

    const bomLen = hasBom ? (activeEncoding === "utf-8-bom" ? 3 : 2) : 0;
    if (size === 0 || offset >= size) {
      return {
        ...base,
        binary: false,
        kind: "text",
        truncated: false,
        offset,
        bytes: 0,
        text: "",
        encoding: activeEncoding,
        bom: hasBom,
      };
    }

    const want = Math.min(maxBytes + 6 + (offset === 0 ? bomLen : 0), size - offset);
    const buf = Buffer.alloc(want);
    const got = await readHandleSlice(fh, real, buf, 0, want, offset);

    if (offset === 0 && bomLen > 0) {
      const rawPayload = buf.subarray(Math.min(got, bomLen), got);
      const cap = Math.min(rawPayload.length, maxBytes);
      const payloadBytes =
        bomLen + cap < size ? cutEncodedChunkBoundary(rawPayload, cap, activeEncoding) : cap;
      const bytes = Math.min(got, bomLen) + payloadBytes;
      const text = decodeBytesWithEncoding(rawPayload.subarray(0, payloadBytes), activeEncoding, {
        stripBom: false,
      });
      return {
        ...base,
        binary: false,
        kind: "text",
        truncated: bytes < size,
        offset: 0,
        bytes,
        text,
        encoding: activeEncoding,
        bom: hasBom,
      };
    }

    // Align mid-file offset onto a valid character boundary.
    let start = 0;
    if (offset < bomLen) {
      start = Math.min(got, bomLen - offset);
    } else if (activeEncoding === "utf-8" || activeEncoding === "utf-8-bom") {
      while (start < got && start < 4 && (buf[start]! & 0xc0) === 0x80) start++;
    } else if (activeEncoding === "utf-16le" || activeEncoding === "utf-16be") {
      if ((offset - bomLen) % 2 !== 0 && got > 0) start = 1;
      // If aligned position lands on a trailing UTF-16 low surrogate (0xDC00..0xDFFF), skip 2 bytes to the next full scalar.
      if (start + 2 <= got) {
        const unit =
          activeEncoding === "utf-16le"
            ? buf[start]! | (buf[start + 1]! << 8)
            : (buf[start]! << 8) | buf[start + 1]!;
        if (unit >= 0xdc00 && unit <= 0xdfff) {
          start += 2;
        }
      }
    }
    offset += start;
    const rawPayload = buf.subarray(start, got);
    const cap = Math.min(rawPayload.length, maxBytes);
    const bytes = offset + cap < size ? cutEncodedChunkBoundary(rawPayload, cap, activeEncoding) : cap;
    const text = decodeBytesWithEncoding(rawPayload.subarray(0, bytes), activeEncoding, {
      stripBom: false,
    });
    return {
      ...base,
      binary: false,
      kind: "text",
      truncated: offset + bytes < size,
      offset,
      bytes,
      text,
      encoding: activeEncoding,
      bom: hasBom,
    };
  } finally {
    await rawFh.close();
  }
}

/** True when `head` is not recognized as valid text in any supported encoding (UTF-8/16/CJK/Latin-1). */
export function looksBinary(head: Uint8Array): boolean {
  return detectFileEncoding(head, { isTruncatedSniff: head.length >= SNIFF_BYTES }).binary;
}

function isGitSegment(name: string): boolean {
  return name.toLowerCase() === ".git";
}

function isMutationProtectedName(name: string): boolean {
  const lower = name.toLowerCase();
  return isPrivateName(name) || lower === "hostd.json" || lower === ".git";
}

async function assertSubtreeSafeToDelete(rootDir: string, realPrivates: string[]): Promise<void> {
  const queue: string[] = [rootDir];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(cur, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      throw new FilesError("forbidden", "目录内包含无权限检查或受保护的条目，禁止递归删除");
    }
    for (const d of dirents) {
      const full = join(cur, d.name);
      if (isGitSegment(d.name)) {
        throw new FilesError("forbidden", "目录内包含 .git 仓库目录，禁止直接递归删除");
      }
      if (
        isMutationProtectedName(d.name) ||
        isPrivateAgentCredentialsPath(full) ||
        realPrivates.some((dir) => inside(dir, full) || inside(full, dir))
      ) {
        throw new FilesError("forbidden", `目录内包含受保护的敏感文件或配置（${d.name}），禁止递归删除`);
      }
      // Never follow symlinks when scanning descendants; rm() unlinks symlinks without traversing them.
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        queue.push(full);
      }
    }
  }
}

function invalidateSmartResolveCache(realRoot: string, targetPath?: string): void {
  for (const [key, entry] of smartResolveCache.entries()) {
    if (
      entry.hit.realRoot === realRoot ||
      (targetPath && (entry.hit.real === targetPath || inside(targetPath, entry.hit.real)))
    ) {
      smartResolveCache.delete(key);
    }
  }
  smartResolveMissCache.clear();
  if (targetPath) {
    const targetPrefix = `${targetPath}\0`;
    for (const [key, entry] of thumbCache.entries()) {
      if (key.startsWith(targetPrefix)) {
        thumbCache.delete(key);
        thumbCacheTotalBytes = Math.max(0, thumbCacheTotalBytes - entry.bytes);
      }
    }
  }
}

async function resolveMutationWorkspaceRoot(root: string | undefined): Promise<string> {
  if (!root || !isAbsolute(root)) throw new FilesError("not_found", "这个 agent 没有工作目录");
  const realRoot = await realpath(root).catch(() => null);
  if (!realRoot) throw new FilesError("not_found", "agent 的工作目录已经不在了");
  return realRoot;
}

function parseMutationRelPath(
  rel: unknown,
  opts: { onEmpty: () => never },
): { raw: string; parts: string[]; rel: string } {
  if (typeof rel !== "string") throw new FilesError("bad_request", "path 要是文字");
  const raw = rel.replace(/\\/g, "/");
  if (raw.length > 4096 || raw.includes("\0")) throw new FilesError("bad_request", "路径不对");
  const looksAbsOrHome = raw.startsWith("/") || raw === "~" || raw.startsWith("~/") || /^[A-Za-z]:/.test(raw);
  if (looksAbsOrHome) {
    throw new FilesError("bad_request", "路径要相对于 agent 的工作目录");
  }
  const parts = raw.split("/").filter((seg) => seg && seg !== ".");
  if (parts.includes("..")) {
    throw new FilesError("forbidden", "不能访问工作目录以外的文件");
  }
  if (parts.length === 0) {
    opts.onEmpty();
  }
  return { raw, parts, rel: parts.join("/") };
}

const WIN_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_WIN_RENAME_DELAYS_MS = [5, 10, 15, 25, 35, 50, 60, 80];
const writePathLocks = new Map<string, Promise<void>>();

/**
 * Serializes concurrent in-process mutations targeting the same file path so Windows NTFS
 * atomic renames (`MoveFileExW`) never collide with sibling writers or `expectedMtime` checks.
 */
export async function withWritePathLock<T>(
  pathKey: string,
  fn: () => Promise<T>,
  platform: NodeJS.Platform = process.platform,
): Promise<T> {
  const key = platform === "win32" ? pathKey.toLowerCase() : pathKey;
  const prev = writePathLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  writePathLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (writePathLocks.get(key) === tail) {
      writePathLocks.delete(key);
    }
  }
}

/**
 * Replaces `to` with `from` via `rename`, retrying transient Windows NTFS sharing/AV locks
 * (`EPERM` / `EACCES` / `EBUSY`) with bounded backoff. Non-Windows platforms execute once directly.
 */
export async function renameWithTransientRetry(
  from: string,
  to: string,
  opts?: {
    platform?: NodeJS.Platform;
    renameFn?: (a: string, b: string) => Promise<void>;
    delaysMs?: number[];
  },
): Promise<void> {
  const platform = opts?.platform ?? process.platform;
  const renameFn = opts?.renameFn ?? rename;
  if (platform !== "win32") {
    await renameFn(from, to);
    return;
  }
  const delays = opts?.delaysMs ?? DEFAULT_WIN_RENAME_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !WIN_TRANSIENT_RENAME_CODES.has(code) || attempt >= delays.length) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]!));
    }
  }
}

/**
 * Atomically writes text content to a file inside `root`, preserving the existing file's encoding
 * by default or transcoding to `p.encoding` when explicitly requested.
 * Strictly confined to `realRoot`: rejects path traversal, external/dangling symlinks,
 * private/credential files (`PRIVATE_NAME`, `.agents/.../credentials`, `hostd.json`, `privateDirs`),
 * directories, payloads > `FILES_LIMITS.writeMax`, and mtime conflicts unless `force: true`.
 */
export async function writeFileContent(
  root: string | undefined,
  p: { path?: string; content?: string; encoding?: string; expectedMtime?: number; force?: boolean },
  o: FilesOptions = {},
): Promise<RpcResult<"files.write">> {
  if (typeof p.content !== "string") {
    throw new FilesError("bad_request", "content 必须是文字内容");
  }
  const content = p.content;
  let explicitEncoding: FileEncoding | null = null;
  if (p.encoding !== undefined) {
    if (typeof p.encoding !== "string" || !p.encoding.trim()) {
      throw new FilesError("bad_request", "encoding 参数无效");
    }
    const normalized = normalizeFileEncoding(p.encoding);
    if (!normalized) {
      throw new FilesError("bad_request", `不支持的文件编码：${p.encoding}`);
    }
    explicitEncoding = normalized;
  }
  if (explicitEncoding !== null) {
    const previewEncoded = encodeTextWithEncoding(content, explicitEncoding);
    if (previewEncoded.byteLength > FILES_LIMITS.writeMax) {
      throw new FilesError(
        "bad_request",
        `文件内容超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 写入上限`,
      );
    }
  }

  const realRoot = await resolveMutationWorkspaceRoot(root);
  const { parts, rel } = parseMutationRelPath(p.path, {
    onEmpty: () => {
      throw new FilesError("bad_request", "需要有效的文件路径");
    },
  });

  if (parts.some(isGitSegment)) {
    throw new FilesError("forbidden", "为防止仓库损坏与安全风险，禁止写入 .git 目录及其内容");
  }
  if (parts.some(isMutationProtectedName) || isPrivateAgentCredentialsPath(rel)) {
    throw new FilesError("forbidden", "这个文件可能存有密钥或敏感配置，禁止写入");
  }

  const parentParts = parts.slice(0, -1);
  const fileName = parts[parts.length - 1]!;
  let realParent: string;
  try {
    realParent = await realpath(join(realRoot, ...parentParts));
  } catch {
    throw new FilesError("not_found", "目标父目录不存在");
  }
  if (!inside(realRoot, realParent)) {
    throw new FilesError("forbidden", "目标路径指向工作目录以外，禁止写入");
  }

  const realParentParts = relative(realRoot, realParent).split(sep).filter(Boolean);
  const realPrivates = await Promise.all((o.privateDirs ?? []).map((dir) => realpath(dir).catch(() => dir)));
  if (realParentParts.some(isGitSegment)) {
    throw new FilesError("forbidden", "为防止仓库损坏与安全风险，禁止写入 .git 目录及其内容");
  }
  if (
    realParentParts.some(isMutationProtectedName) ||
    isPrivateAgentCredentialsPath(realParent) ||
    realPrivates.some((dir) => inside(dir, realParent))
  ) {
    throw new FilesError("forbidden", "这是受保护的敏感目录，禁止写入");
  }

  const candidate = join(realParent, fileName);
  if (isPrivateAgentCredentialsPath(candidate) || realPrivates.some((dir) => inside(dir, candidate))) {
    throw new FilesError("forbidden", "这是受保护的敏感文件，禁止写入");
  }

  return withWritePathLock(candidate, async () => {
    let realTarget = candidate;
    let existingMode: number | undefined;
    let existingSt: Awaited<ReturnType<typeof stat>> | null = null;

    let lst: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      lst = await lstat(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        if (code === "EACCES" || code === "EPERM") throw new FilesError("forbidden", "没有权限访问目标文件");
        throw err;
      }
    }

    if (lst) {
      if (lst.isSymbolicLink()) {
        const resolvedLink = await realpath(candidate).catch(() => null);
        if (!resolvedLink) {
          throw new FilesError("forbidden", "不能通过无效符号链接写入文件");
        }
        if (!inside(realRoot, resolvedLink)) {
          throw new FilesError("forbidden", "这个链接指向工作目录以外，禁止写入");
        }
        const linkParts = relative(realRoot, resolvedLink).split(sep).filter(Boolean);
        if (
          linkParts.some(isMutationProtectedName) ||
          isMutationProtectedName(basename(resolvedLink)) ||
          isPrivateAgentCredentialsPath(resolvedLink) ||
          realPrivates.some((dir) => inside(dir, resolvedLink))
        ) {
          throw new FilesError("forbidden", "这个链接指向受保护的敏感文件，禁止写入");
        }
        const linkSt = await stat(resolvedLink);
        if (linkSt.isDirectory()) throw new FilesError("bad_request", "这是一个目录，不能按文件写入");
        if (!linkSt.isFile()) throw new FilesError("bad_request", "这不是普通文件，无法写入");
        realTarget = resolvedLink;
        existingSt = linkSt;
      } else if (lst.isDirectory()) {
        throw new FilesError("bad_request", "这是一个目录，不能按文件写入");
      } else if (!lst.isFile()) {
        throw new FilesError("bad_request", "这不是普通文件，无法写入");
      } else {
        existingSt = lst;
      }
      existingMode = existingSt.mode & 0o777;
    }

    const performWrite = async (): Promise<RpcResult<"files.write">> => {
      if (realTarget !== candidate) {
        // Re-read current stat under the target's lock when writing through a symlink.
        existingSt = await stat(realTarget).catch(() => null);
        existingMode = existingSt ? existingSt.mode & 0o777 : undefined;
      }
      const hasExpectedMtime = typeof p.expectedMtime === "number" && Number.isFinite(p.expectedMtime);
      if (hasExpectedMtime && !p.force) {
        if (!existingSt) {
          throw new FilesError("conflict", "文件已被外部删除或修改，请先重新加载或选择覆盖保存");
        }
        if (Math.round(Number(existingSt.mtimeMs)) !== Math.round(p.expectedMtime!)) {
          throw new FilesError("conflict", "文件已被外部修改，请先重新加载或选择覆盖保存");
        }
      }

      let targetEncoding: FileEncoding = explicitEncoding ?? "utf-8";
      const existingSize = existingSt ? Number(existingSt.size) : 0;
      if (explicitEncoding === null && existingSize > 0) {
        let sniffFh: FileHandle | null = null;
        try {
          sniffFh = await open(realTarget, "r");
          const sniffBuf = Buffer.alloc(Math.min(SNIFF_BYTES, existingSize));
          const sniffRead = await readHandleSlice(sniffFh, realTarget, sniffBuf, 0, sniffBuf.length, 0);
          const detected = detectFileEncoding(sniffBuf.subarray(0, sniffRead), {
            isTruncatedSniff: sniffRead < existingSize,
            totalSize: existingSize,
          });
          if (!detected.binary) {
            targetEncoding = detected.encoding;
          }
        } catch {
          // Keep UTF-8 default if existing file header cannot be sniffed.
        } finally {
          if (sniffFh) await sniffFh.close().catch(() => {});
        }
      }

      const encodedBytes = encodeTextWithEncoding(content, targetEncoding);
      if (encodedBytes.byteLength > FILES_LIMITS.writeMax) {
        throw new FilesError(
          "bad_request",
          `文件内容超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 写入上限`,
        );
      }

      const targetDir = dirname(realTarget);
      const tmpPath = join(
        targetDir,
        `.herdr-pocket-tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`,
      );
      let fh: FileHandle | null = null;
      try {
        fh = await open(tmpPath, "wx", existingMode ?? 0o644);
        await fh.writeFile(encodedBytes);
        await fh.sync().catch(() => {});
        await fh.close();
        fh = null;
        if (existingMode !== undefined && process.platform !== "win32") {
          await chmod(tmpPath, existingMode).catch(() => {});
        }
        await renameWithTransientRetry(tmpPath, realTarget);
      } catch (err) {
        if (fh) await fh.close().catch(() => {});
        await unlink(tmpPath).catch(() => {});
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
          throw new FilesError("forbidden", "没有权限写入这个文件");
        }
        throw err;
      }

      const afterSt = await stat(realTarget);
      invalidateSmartResolveCache(realRoot, realTarget);
      return {
        path: rel,
        size: afterSt.size,
        mtime: Math.round(afterSt.mtimeMs),
        encoding: targetEncoding,
        bom: hasFileEncodingBom(targetEncoding),
      };
    };

    return realTarget === candidate ? performWrite() : withWritePathLock(realTarget, performWrite);
  });
}

/**
 * Deletes a file, symlink, or directory inside `root`.
 * Refuses the workspace root, `.git`, paths outside `realRoot`, private/credential paths,
 * and non-empty directories unless `recursive: true`.
 * Symlinks inside `realRoot` are unlinked directly via `lstat` + `unlink` without following targets.
 */
export async function deleteFileEntry(
  root: string | undefined,
  p: { path?: string; recursive?: boolean },
  o: FilesOptions = {},
): Promise<RpcResult<"files.delete">> {
  const realRoot = await resolveMutationWorkspaceRoot(root);
  const { parts, rel } = parseMutationRelPath(p.path, {
    onEmpty: () => {
      throw new FilesError("forbidden", "不能删除工作区根目录");
    },
  });

  if (parts.some(isGitSegment)) {
    throw new FilesError("forbidden", "为防止仓库损坏，不能直接删除 .git 目录及其内容");
  }
  if (parts.some(isMutationProtectedName) || isPrivateAgentCredentialsPath(rel)) {
    throw new FilesError("forbidden", "这个路径可能存有密钥或敏感配置，禁止删除");
  }

  const parentParts = parts.slice(0, -1);
  const entryName = parts[parts.length - 1]!;
  let realParent: string;
  try {
    realParent = await realpath(join(realRoot, ...parentParts));
  } catch {
    throw new FilesError("not_found", "没有这个文件或目录");
  }
  if (!inside(realRoot, realParent)) {
    throw new FilesError("forbidden", "不能删除工作目录以外的文件");
  }

  const realParentParts = relative(realRoot, realParent).split(sep).filter(Boolean);
  const realRelParts = [...realParentParts, entryName];
  if (realRelParts.some(isGitSegment)) {
    throw new FilesError("forbidden", "为防止仓库损坏，不能直接删除 .git 目录及其内容");
  }
  const target = join(realParent, entryName);
  if (target === realRoot || !inside(realRoot, target)) {
    throw new FilesError("forbidden", "不能删除工作区根目录或目录外的文件");
  }
  if (realRelParts.some(isMutationProtectedName) || isPrivateAgentCredentialsPath(target)) {
    throw new FilesError("forbidden", "这个路径可能存有密钥或敏感配置，禁止删除");
  }

  const realPrivates = await Promise.all((o.privateDirs ?? []).map((dir) => realpath(dir).catch(() => dir)));
  if (realPrivates.some((dir) => inside(dir, target) || inside(target, dir))) {
    throw new FilesError("forbidden", "这是受保护的私有目录，禁止删除");
  }

  let lst;
  try {
    lst = await lstat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new FilesError("not_found", "没有这个文件或目录");
    if (code === "EACCES" || code === "EPERM") throw new FilesError("forbidden", "没有权限删除这个条目");
    throw err;
  }

  // Symlinks are unlinked directly; never follow a symlink to delete external targets.
  if (lst.isSymbolicLink()) {
    try {
      await unlink(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new FilesError("not_found", "没有这个文件或目录");
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new FilesError("forbidden", "没有权限删除这个符号链接");
      }
      throw err;
    }
    invalidateSmartResolveCache(realRoot, target);
    return { path: rel, kind: "file" };
  }

  const isDir = lst.isDirectory();
  if (isDir) {
    if (!p.recursive) {
      let children: string[];
      try {
        children = await readdir(target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") throw new FilesError("forbidden", "没有权限读取或删除该目录");
        throw err;
      }
      if (children.length > 0) {
        throw new FilesError("bad_request", "目录非空，需要确认递归删除");
      }
      try {
        await rmdir(target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new FilesError("not_found", "没有这个文件或目录");
        if (code === "ENOTEMPTY" || code === "EEXIST") {
          throw new FilesError("bad_request", "目录非空，需要确认递归删除");
        }
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
          throw new FilesError("forbidden", "没有权限删除该目录");
        }
        throw err;
      }
    } else {
      await assertSubtreeSafeToDelete(target, realPrivates);
      try {
        await rm(target, { recursive: true, force: false });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new FilesError("not_found", "没有这个文件或目录");
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
          throw new FilesError("forbidden", "没有权限删除该目录");
        }
        throw err;
      }
    }
    invalidateSmartResolveCache(realRoot, target);
    return { path: rel, kind: "dir" };
  }

  try {
    await rm(target, { recursive: false, force: false });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new FilesError("not_found", "没有这个文件或目录");
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new FilesError("forbidden", "没有权限删除该文件");
    }
    throw err;
  }
  invalidateSmartResolveCache(realRoot, target);
  return { path: rel, kind: "file" };
}

const FOLDER_LIMIT = 200;

function compactHome(p: string, home: string): string {
  if (!home || home === "/" || home === "\\") return p;
  if (p === home) return "~";
  return p.startsWith(`${home}${sep}`) ? `~${sep}${p.slice(home.length + 1)}` : p;
}

/** Lists subdirectories inside `inputPath` (defaulting to the user's home directory) for folder picking. */
export async function listFolders(
  inputPath: unknown,
  hidden = false,
  o: FilesOptions = {},
): Promise<RpcResult<"folders.list">> {
  const home = await realpath(homedir()).catch(() => homedir());
  let target = typeof inputPath === "string" ? inputPath.trim() : "";
  if (!target || target === "~") target = home;
  else if (target.startsWith("~/") || target.startsWith("~\\")) target = join(home, target.slice(2));
  if (target.length > 4096 || target.includes("\0")) throw new FilesError("bad_request", "路径不对");

  let real: string;
  try {
    real = await realpath(target);
  } catch {
    throw new FilesError("not_found", "没有这个目录");
  }
  const st = await stat(real).catch(() => null);
  if (!st?.isDirectory()) throw new FilesError("bad_request", "这不是一个目录");

  const resolvedPrivate = await Promise.all((o.privateDirs ?? []).map((dir) => realpath(dir).catch(() => dir)));
  const isRestricted = (p: string): boolean => {
    const parts = p.split(/[\\/]+/).filter(Boolean);
    if (parts.some(isPrivateName) || isPrivateAgentCredentialsPath(p)) return true;
    return resolvedPrivate.some((dir) => inside(dir, p));
  };
  if (isRestricted(real)) throw new FilesError("forbidden", "这个目录可能存有密钥或私有配置，不能浏览");

  let dirents;
  try {
    dirents = await readdir(real, { withFileTypes: true });
  } catch (e) {
    throw new FilesError("forbidden", `读不了这个目录（${(e as NodeJS.ErrnoException).code ?? "error"}）`);
  }

  const dirs: string[] = [];
  for (const d of dirents) {
    if (!hidden && (d.name.startsWith(".") || d.name === "node_modules")) continue;
    if (isPrivateName(d.name)) continue;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) {
      const linkTarget = await realpath(join(real, d.name)).catch(() => undefined);
      if (!linkTarget || isRestricted(linkTarget)) continue;
      const lst = await stat(linkTarget).catch(() => null);
      isDir = Boolean(lst?.isDirectory());
    }
    if (isDir) dirs.push(d.name);
  }
  dirs.sort(byName);

  const up = dirname(real);
  const parent = up && up !== real ? compactHome(up, home) : null;
  const displayPath = compactHome(real, home);

  return {
    path: displayPath,
    displayPath,
    parent,
    entries: dirs.slice(0, FOLDER_LIMIT).map((name) => ({
      name,
      path: compactHome(join(real, name), home),
    })),
  };
}
