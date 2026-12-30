import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { RpcResult } from "@herdr-pocket/protocol";

export interface ConditionalFileReadParams {
  offset?: number;
  maxBytes?: number;
  encoding?: string;
  thumbnail?: boolean;
  ifNoneMatchVersion?: string;
  ifNoneMatchMtime?: number;
  ifNoneMatchSize?: number;
}

export interface ConditionalFileReadBase {
  path: string;
  resolvedPath?: string;
  size: number;
  mtime: number;
  maxBytes: number;
  language?: string;
  mime?: string;
  binary: boolean;
  isRichBinary?: boolean;
  kind?: RpcResult<"files.read">["kind"];
}

export interface ConditionalFileReadStat {
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
}

const MAX_CONDITIONAL_HASH_BYTES = 24 * 1024 * 1024;

function computeFileVersion(
  realPath: string,
  st: ConditionalFileReadStat,
  encoding: string | undefined,
  rawBytes: Buffer,
): string {
  const hash = createHash("sha256");
  hash.update(realPath);
  hash.update("\u0000");
  hash.update(String(st.dev));
  hash.update(":");
  hash.update(String(st.ino));
  hash.update(":");
  hash.update(String(st.size));
  hash.update(":");
  hash.update(encoding ?? "");
  hash.update("\u0000");
  hash.update(rawBytes);
  return `v2:${hash.digest("base64url").slice(0, 32)}`;
}

function validateOptionalIntegerStamp(value: number | undefined, expected: number): boolean {
  if (value === undefined) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value === expected;
}

/**
 * Wraps an already-read full-file Buffer behind the `FileHandle.read` contract so
 * downstream decoding (`image`, `media`, `office`, `sniff`, `text`) consumes the
 * EXACT same byte snapshot that `version` was hashed from — zero second open, zero
 * second disk read, and mathematically impossible for body & version to diverge.
 */
function createSnapshotReadHandle(fh: FileHandle, snapshot: Buffer): FileHandle {
  return new Proxy(fh, {
    get(target, prop, receiver) {
      if (prop === "read") {
        return async (
          buffer: Uint8Array,
          offset = 0,
          length = buffer.byteLength,
          position: number | null = 0,
        ) => {
          const pos = typeof position === "number" && position >= 0 ? position : 0;
          const n = Math.min(length, Math.max(0, snapshot.byteLength - pos));
          if (n > 0) snapshot.copy(buffer, offset, pos, pos + n);
          return { bytesRead: n, buffer };
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

async function readFullSnapshotFromHandle(fh: FileHandle, expectedSize: number): Promise<Buffer | null> {
  if (expectedSize === 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(expectedSize);
  let got = 0;
  while (got < expectedSize) {
    const res = await fh.read(buf, got, expectedSize - got, got);
    if (res.bytesRead <= 0) return null;
    got += res.bytesRead;
  }
  // Probe 1 byte past EOF: if the file grew during read, refuse to certify a version.
  const probe = Buffer.allocUnsafe(1);
  const extra = await fh.read(probe, 0, 1, expectedSize);
  if (extra.bytesRead > 0) return null;
  return buf;
}

/**
 * Single-open, single-read conditional revalidation for `files.read`.
 *
 * Security & atomicity invariants (strictly fail-closed):
 * 1. Uses the ALREADY-OPEN `fh` (never opens `realPath` a second time, never calls `fsp.readFile`).
 * 2. Reads `fullBuf` ONCE from `fh`, checks `fstat(fh)` before & after reading against the outer `st`,
 *    and computes `version = v2:sha256(realPath, dev, ino, size, encoding, fullBuf)` directly over `fullBuf`.
 * 3. On hit: returns `{ unchangedHit }` immediately (~280 B on wire, 1 single open/read).
 * 4. On miss: returns `{ version, readFh }` where `readFh` serves the EXACT SAME `fullBuf` in memory to
 *    every downstream branch in `files.ts` (zero extra disk I/O and 0% chance of body/version mismatch).
 * 5. If `fstat` changes mid-read or file size shifted: omits `version` (fail-closed) while still returning
 *    consistent `readFh` bytes.
 */
export async function evaluateConditionalFileReadHandle(
  fh: FileHandle,
  realPath: string,
  outerSt: ConditionalFileReadStat,
  params: ConditionalFileReadParams,
  meta: ConditionalFileReadBase,
): Promise<{ version?: string; unchangedHit?: RpcResult<"files.read">; readFh: FileHandle }> {
  if (params.thumbnail === true) return { readFh: fh };
  if (typeof params.offset === "number" && params.offset !== 0) return { readFh: fh };
  if (meta.size < 0 || meta.size > MAX_CONDITIONAL_HASH_BYTES) return { readFh: fh };
  if (!meta.isRichBinary && meta.maxBytes < meta.size) return { readFh: fh };

  let beforeSt: ConditionalFileReadStat;
  try {
    beforeSt = await fh.stat();
  } catch {
    return { readFh: fh };
  }
  if (
    beforeSt.dev !== outerSt.dev ||
    beforeSt.ino !== outerSt.ino ||
    beforeSt.size !== outerSt.size
  ) {
    return { readFh: fh };
  }

  let snapshot: Buffer | null;
  try {
    snapshot = await readFullSnapshotFromHandle(fh, meta.size);
  } catch {
    return { readFh: fh };
  }
  if (!snapshot) return { readFh: fh };

  let afterSt: ConditionalFileReadStat;
  try {
    afterSt = await fh.stat();
  } catch {
    return { readFh: createSnapshotReadHandle(fh, snapshot) };
  }
  const readFh = createSnapshotReadHandle(fh, snapshot);
  const stableDuringRead =
    afterSt.dev === beforeSt.dev &&
    afterSt.ino === beforeSt.ino &&
    afterSt.size === beforeSt.size &&
    afterSt.mtimeMs === beforeSt.mtimeMs &&
    afterSt.ctimeMs === beforeSt.ctimeMs;
  if (!stableDuringRead) {
    // Concurrent mutation detected during read: serve snapshot bytes cleanly without certifying a version tag.
    return { readFh };
  }

  const version = computeFileVersion(realPath, beforeSt, params.encoding, snapshot);
  const reqVersion = typeof params.ifNoneMatchVersion === "string" ? params.ifNoneMatchVersion.trim() : "";
  if (
    !reqVersion.startsWith("v2:") ||
    reqVersion !== version ||
    !validateOptionalIntegerStamp(params.ifNoneMatchMtime, meta.mtime) ||
    !validateOptionalIntegerStamp(params.ifNoneMatchSize, meta.size)
  ) {
    return { version, readFh };
  }

  return {
    version,
    readFh,
    unchangedHit: {
      path: meta.path,
      ...(meta.resolvedPath ? { resolvedPath: meta.resolvedPath } : {}),
      size: meta.size,
      mtime: meta.mtime,
      version,
      ...(meta.language ? { language: meta.language } : {}),
      ...(meta.mime ? { mime: meta.mime } : {}),
      binary: meta.binary,
      ...(meta.kind ? { kind: meta.kind } : {}),
      truncated: false,
      offset: 0,
      bytes: 0,
      unchanged: true,
    },
  };
}
