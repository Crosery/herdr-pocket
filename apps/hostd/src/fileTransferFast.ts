/**
 * Fast Binary File Transfer & Directory ETag 304 Negotiation Helper for hostd.
 *
 * Addresses remote file-browsing bottlenecks without altering existing RPC contracts:
 * 1. Directory ETag Cache (`listDirectoryWithEtag`): computes deterministic weak ETags from
 *    directory metadata + entry digest and returns `{ notModified: true, etag }` on
 *    `If-None-Match` hit with ZERO directory entry serialization.
 * 2. Zero-Base64 Binary Chunk Framing (`HPFB` v1): streams raw binary chunks with only a
 *    22-byte (or 54-byte with SHA-256) header per chunk, eliminating the 33.3% Base64 wire
 *    expansion and JSON-escaping overhead of legacy JSON-RPC file reads.
 * 3. Preserves hostd's full path-containment (`resolveInside`) and private credential guards.
 */
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import type { FileEntry } from "@herdr-pocket/protocol";
import {
  FilesError,
  isPrivateAgentCredentialsPath,
  isPrivateName,
  listFiles,
  readHandleSlice,
  resolveInside,
  type FilesOptions,
} from "./files.ts";

/** 4-byte ASCII magic header `"HPFB"` (Herdr Pocket File Binary). */
export const BINARY_FILE_FRAME_MAGIC = 0x48504642;
export const BINARY_FILE_FRAME_VERSION = 1;
export const BINARY_FILE_FLAG_EOF = 0x01;
export const BINARY_FILE_FLAG_HAS_SHA256 = 0x02;
export const BINARY_FILE_HEADER_BASE_BYTES = 22;
export const BINARY_FILE_SHA256_BYTES = 32;
export const FAST_FILE_DEFAULT_CHUNK_BYTES = 256 * 1024;
export const FAST_FILE_MAX_CHUNK_BYTES = 1024 * 1024;
export const DIR_ETAG_CACHE_MAX_ENTRIES = 256;

export interface BinaryFileFrame {
  readonly seq: number;
  readonly offset: number;
  readonly eof: boolean;
  readonly sha256?: string;
  readonly payload: Uint8Array;
}

export interface DirectoryEtagResult {
  readonly notModified: boolean;
  readonly etag: string;
  readonly path: string;
  readonly root?: string;
  readonly entries?: readonly FileEntry[];
  readonly truncated?: boolean;
  readonly cacheHit: boolean;
}

export interface BinaryFileMetaResult {
  readonly notModified: boolean;
  readonly etag: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface DirCacheEntry {
  readonly dirMtimeMs: number;
  readonly dirCtimeMs: number;
  readonly dirIno: number;
  readonly etag: string;
  readonly root: string;
  readonly path: string;
  readonly entries: readonly FileEntry[];
  readonly truncated: boolean;
  readonly entryMtimeMax: number;
}

/** Encodes a raw binary file chunk into a zero-Base64 `HPFB` binary frame. */
export function encodeBinaryFileFrame(params: {
  readonly seq: number;
  readonly offset: number;
  readonly payload: Uint8Array;
  readonly eof: boolean;
  readonly includeSha256?: boolean;
}): Uint8Array {
  const includeHash = params.includeSha256 !== false;
  const flags = (params.eof ? BINARY_FILE_FLAG_EOF : 0) | (includeHash ? BINARY_FILE_FLAG_HAS_SHA256 : 0);
  const headerLen = BINARY_FILE_HEADER_BASE_BYTES + (includeHash ? BINARY_FILE_SHA256_BYTES : 0);
  const out = new Uint8Array(headerLen + params.payload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint32(0, BINARY_FILE_FRAME_MAGIC, false);
  out[4] = BINARY_FILE_FRAME_VERSION;
  out[5] = flags;
  view.setBigUint64(6, BigInt(params.offset), false);
  view.setUint32(14, params.payload.length, false);
  view.setUint32(18, params.seq >>> 0, false);

  if (includeHash) {
    const digest = createHash("sha256").update(params.payload).digest();
    out.set(digest, BINARY_FILE_HEADER_BASE_BYTES);
  }
  out.set(params.payload, headerLen);
  return out;
}

/** Decodes and verifies a `HPFB` binary file chunk frame (validates magic, length, and SHA-256). */
export function decodeBinaryFileFrame(frame: Uint8Array): BinaryFileFrame {
  if (frame.length < BINARY_FILE_HEADER_BASE_BYTES) {
    throw new FilesError("bad_request", "truncated binary file frame header");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== BINARY_FILE_FRAME_MAGIC) {
    throw new FilesError("bad_request", "invalid binary file frame magic");
  }
  const version = frame[4]!;
  if (version !== BINARY_FILE_FRAME_VERSION) {
    throw new FilesError("bad_request", `unsupported binary file frame version ${version}`);
  }
  const flags = frame[5]!;
  const eof = (flags & BINARY_FILE_FLAG_EOF) !== 0;
  const hasSha256 = (flags & BINARY_FILE_FLAG_HAS_SHA256) !== 0;
  const offset = Number(view.getBigUint64(6, false));
  const chunkLen = view.getUint32(14, false);
  const seq = view.getUint32(18, false);
  const headerLen = BINARY_FILE_HEADER_BASE_BYTES + (hasSha256 ? BINARY_FILE_SHA256_BYTES : 0);

  if (frame.length !== headerLen + chunkLen) {
    throw new FilesError("bad_request", "binary file frame length mismatch");
  }
  const payload = frame.subarray(headerLen);
  let sha256: string | undefined;
  if (hasSha256) {
    const expected = Buffer.from(frame.subarray(BINARY_FILE_HEADER_BASE_BYTES, headerLen)).toString("hex");
    const actual = createHash("sha256").update(payload).digest("hex");
    if (actual !== expected) {
      throw new FilesError("conflict", "binary file chunk SHA-256 integrity mismatch");
    }
    sha256 = actual;
  }

  return { seq, offset, eof, ...(sha256 ? { sha256 } : {}), payload };
}

/** Normalizes and checks whether an HTTP `If-None-Match` header matches a target ETag. */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch?.trim()) return false;
  const stripWeak = (v: string) => v.trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  for (const part of ifNoneMatch.split(",")) {
    const clean = part.trim();
    if (clean === "*" || stripWeak(clean) === target) return true;
  }
  return false;
}

/** Computes a deterministic file ETag from file size, mtimeMs, and inode. */
export function computeFileEtag(st: { readonly size: number; readonly mtimeMs: number; readonly ino?: number }): string {
  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${st.ino ?? 0}`;
  const hash = createHash("sha256").update(sig).digest("base64url").slice(0, 18);
  return `"f-${hash}"`;
}

function computeDirectoryEtag(
  dirPath: string,
  entries: readonly FileEntry[],
  truncated: boolean,
  opts: { hidden?: boolean; all?: boolean; limit?: number },
): string {
  const h = createHash("sha256");
  h.update(`dir-etag-v1\0${dirPath}\0${Boolean(opts.hidden)}\0${Boolean(opts.all)}\0${opts.limit ?? 0}\0${truncated}\n`);
  for (const e of entries) {
    h.update(`${e.name}\0${e.kind}\0${e.size ?? -1}\0${e.mtime ?? -1}\0${e.gitStatus ?? ""}\n`);
  }
  return `W/"d-${h.digest("base64url").slice(0, 20)}"`;
}

/** Bounded LRU cache for directory listings + ETag 304 negotiation on hostd. */
export class DirectoryEtagCache {
  private readonly cache = new Map<string, DirCacheEntry>();
  private readonly maxEntries: number;
  private scanCount = 0;
  private cacheHits = 0;

  constructor(maxEntries = DIR_ETAG_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(8, maxEntries);
  }

  get stats(): { readonly size: number; readonly scanCount: number; readonly cacheHits: number } {
    return { size: this.cache.size, scanCount: this.scanCount, cacheHits: this.cacheHits };
  }

  clear(): void {
    this.cache.clear();
    this.scanCount = 0;
    this.cacheHits = 0;
  }

  /**
   * Lists a directory with ETag negotiation.
   * When `ifNoneMatch` matches the current directory ETag, returns `{ notModified: true, etag }`
   * without serializing or transmitting the entry list.
   */
  async listWithEtag(
    root: string | undefined,
    params: {
      readonly path?: string;
      readonly hidden?: boolean;
      readonly all?: boolean;
      readonly limit?: number;
      readonly ifNoneMatch?: string;
      readonly revalidateEntries?: boolean;
    },
    filesOpts: FilesOptions = {},
  ): Promise<DirectoryEtagResult> {
    const { realRoot, real, rel } = await resolveInside(root, params.path, filesOpts);
    const st = await stat(real);
    if (!st.isDirectory()) throw new FilesError("bad_request", "target path is not a directory");

    const cacheKey = `${real}|h=${Boolean(params.hidden)}|a=${Boolean(params.all)}|l=${params.limit ?? ""}`;
    const existing = this.cache.get(cacheKey);
    const dirMetaUnchanged =
      existing !== undefined &&
      !params.revalidateEntries &&
      existing.dirMtimeMs === Math.round(st.mtimeMs) &&
      existing.dirCtimeMs === Math.round(st.ctimeMs) &&
      existing.dirIno === Number(st.ino);

    if (dirMetaUnchanged && existing) {
      // Touch LRU position
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, existing);
      this.cacheHits += 1;
      if (etagMatches(params.ifNoneMatch, existing.etag)) {
        return { notModified: true, etag: existing.etag, path: rel, cacheHit: true };
      }
      return {
        notModified: false,
        etag: existing.etag,
        root: existing.root,
        path: existing.path,
        entries: existing.entries,
        truncated: existing.truncated,
        cacheHit: true,
      };
    }

    this.scanCount += 1;
    const listed = await listFiles(realRoot, { path: rel, hidden: params.hidden, all: params.all, limit: params.limit }, filesOpts);
    const etag = computeDirectoryEtag(rel, listed.entries, listed.truncated, params);
    let maxMtime = 0;
    for (const e of listed.entries) {
      if (typeof e.mtime === "number" && e.mtime > maxMtime) maxMtime = e.mtime;
    }

    const nextEntry: DirCacheEntry = {
      dirMtimeMs: Math.round(st.mtimeMs),
      dirCtimeMs: Math.round(st.ctimeMs),
      dirIno: Number(st.ino),
      etag,
      root: listed.root,
      path: listed.path,
      entries: listed.entries,
      truncated: listed.truncated,
      entryMtimeMax: maxMtime,
    };
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, nextEntry);
    if (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }

    if (etagMatches(params.ifNoneMatch, etag)) {
      return { notModified: true, etag, path: rel, cacheHit: false };
    }
    return {
      notModified: false,
      etag,
      root: listed.root,
      path: listed.path,
      entries: listed.entries,
      truncated: listed.truncated,
      cacheHit: false,
    };
  }
}

/** Resolves a safe, non-private regular file inside `root` and checks `If-None-Match` ETag. */
async function resolveReadableFile(
  root: string | undefined,
  relPath: string,
  filesOpts: FilesOptions = {},
): Promise<{ real: string; rel: string; size: number; mtimeMs: number; etag: string }> {
  const { real, rel } = await resolveInside(root, relPath, filesOpts);
  for (const seg of rel.split("/")) {
    if (isPrivateName(seg)) {
      throw new FilesError("forbidden", "private credential files cannot be read");
    }
  }
  if (isPrivateAgentCredentialsPath(real)) {
    throw new FilesError("forbidden", "private agent credential files cannot be read");
  }
  const st = await stat(real);
  if (!st.isFile()) throw new FilesError("bad_request", "target path is not a regular file");
  return {
    real,
    rel,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    etag: computeFileEtag({ size: st.size, mtimeMs: st.mtimeMs, ino: Number(st.ino) }),
  };
}

/** Checks file metadata and performs ETag `If-None-Match` validation before streaming. */
export async function statFileWithEtag(
  root: string | undefined,
  relPath: string,
  ifNoneMatch?: string,
  filesOpts: FilesOptions = {},
): Promise<BinaryFileMetaResult> {
  const info = await resolveReadableFile(root, relPath, filesOpts);
  return {
    notModified: etagMatches(ifNoneMatch, info.etag),
    etag: info.etag,
    path: info.rel,
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

/** Reads a single raw binary range from a file (zero Base64 encoding) with ETag support. */
export async function readBinaryFileChunk(
  root: string | undefined,
  params: {
    readonly path: string;
    readonly offset?: number;
    readonly length?: number;
    readonly seq?: number;
    readonly includeSha256?: boolean;
    readonly ifNoneMatch?: string;
  },
  filesOpts: FilesOptions = {},
): Promise<
  | { readonly notModified: true; readonly etag: string; readonly size: number; readonly mtimeMs: number }
  | {
      readonly notModified: false;
      readonly etag: string;
      readonly size: number;
      readonly mtimeMs: number;
      readonly frame: Uint8Array;
      readonly bytesRead: number;
      readonly eof: boolean;
    }
> {
  const info = await resolveReadableFile(root, params.path, filesOpts);
  if (etagMatches(params.ifNoneMatch, info.etag)) {
    return { notModified: true, etag: info.etag, size: info.size, mtimeMs: info.mtimeMs };
  }
  const offset = Math.max(0, Math.min(info.size, Math.floor(params.offset ?? 0)));
  const reqLen = Math.max(1, Math.min(FAST_FILE_MAX_CHUNK_BYTES, Math.floor(params.length ?? FAST_FILE_DEFAULT_CHUNK_BYTES)));
  const toRead = Math.min(reqLen, Math.max(0, info.size - offset));
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  if (toRead > 0) {
    const fh = await open(info.real, "r");
    try {
      bytesRead = await readHandleSlice(fh, info.real, buf, 0, toRead, offset);
    } finally {
      await fh.close();
    }
  }
  const payload = buf.subarray(0, bytesRead);
  const eof = offset + bytesRead >= info.size;
  const frame = encodeBinaryFileFrame({
    seq: params.seq ?? 0,
    offset,
    payload,
    eof,
    includeSha256: params.includeSha256,
  });
  return { notModified: false, etag: info.etag, size: info.size, mtimeMs: info.mtimeMs, frame, bytesRead, eof };
}

/** Async generator yielding sequential `HPFB` binary frames across a file or byte range. */
export async function* streamBinaryFileFrames(
  root: string | undefined,
  params: {
    readonly path: string;
    readonly start?: number;
    readonly end?: number;
    readonly chunkBytes?: number;
    readonly includeSha256?: boolean;
  },
  filesOpts: FilesOptions = {},
): AsyncGenerator<{ readonly frame: Uint8Array; readonly offset: number; readonly bytes: number; readonly eof: boolean; readonly etag: string; readonly totalSize: number }> {
  const info = await resolveReadableFile(root, params.path, filesOpts);
  const chunkSize = Math.max(1024, Math.min(FAST_FILE_MAX_CHUNK_BYTES, Math.floor(params.chunkBytes ?? FAST_FILE_DEFAULT_CHUNK_BYTES)));
  const start = Math.max(0, Math.min(info.size, Math.floor(params.start ?? 0)));
  const endInclusive = params.end !== undefined ? Math.min(info.size - 1, Math.floor(params.end)) : info.size - 1;
  if (info.size === 0 || start > endInclusive) {
    const emptyFrame = encodeBinaryFileFrame({ seq: 0, offset: start, payload: new Uint8Array(0), eof: true, includeSha256: params.includeSha256 });
    yield { frame: emptyFrame, offset: start, bytes: 0, eof: true, etag: info.etag, totalSize: info.size };
    return;
  }

  const fh = await open(info.real, "r");
  try {
    let cursor = start;
    let seq = 0;
    while (cursor <= endInclusive) {
      const want = Math.min(chunkSize, endInclusive - cursor + 1);
      const buf = Buffer.allocUnsafe(want);
      const bytesRead = await readHandleSlice(fh, info.real, buf, 0, want, cursor);
      const payload = buf.subarray(0, bytesRead);
      const eof = bytesRead === 0 || cursor + bytesRead > endInclusive;
      const frame = encodeBinaryFileFrame({
        seq,
        offset: cursor,
        payload,
        eof,
        includeSha256: params.includeSha256,
      });
      yield { frame, offset: cursor, bytes: bytesRead, eof, etag: info.etag, totalSize: info.size };
      cursor += bytesRead;
      seq += 1;
      if (bytesRead === 0) break;
    }
  } finally {
    await fh.close();
  }
}
