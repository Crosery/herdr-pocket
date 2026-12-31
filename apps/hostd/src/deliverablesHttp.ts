/**
 * HTTP static reader and lightweight raster image dimension probe for hostd deliverables.
 *
 * Serves ONLY files verified by `DeliverablesRegistry.verifyWhitelistedRead` under
 * `/v1/deliverables/file/<token>?session=<sessionKey>`, using `O_RDONLY | O_NOFOLLOW` + `fstat`
 * to close post-check symlink TOCTOU windows, RFC 6266 ASCII-safe `Content-Disposition`,
 * and strict security headers (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`,
 * `Cache-Control: private, no-store`).
 */

import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import {
  CHAT_DELIVERABLE_HTTP_PREFIX,
  CHAT_DELIVERABLE_LIMITS,
  type ChatDeliverableFileItem,
  type ChatDeliverablePhotoItem,
} from "@herdr-pocket/protocol";

const MAX_SAFE_FILENAME_HEADER_CHARS = 180;

export interface VerifiedDeliverableAsset {
  readonly realPath: string;
  readonly item: ChatDeliverableFileItem | ChatDeliverablePhotoItem;
  readonly sizeBytes: number;
  readonly mime: string;
}

export type VerifyDeliverableAssetFn = (params: {
  readonly sessionKey: string;
  readonly token: string;
}) => Promise<VerifiedDeliverableAsset>;

/** Extracts pixel width/height from PNG, GIF, JPEG, or WebP headers without external decoders. */
export function parseRasterImageDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (
    buf.length >= 30 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    const tag = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
    if (tag === "VP8X") {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (tag === "VP8 ") {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (tag === "VP8L") {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.length) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        break;
      }
      offset += segLen;
    }
  }
  return null;
}

function parseRangeHeader(header: string, size: number): { start: number; end: number } | "invalid" | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if ((!rawStart && !rawEnd) || size <= 0) return "invalid";
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Math.min(size - 1, Number(rawEnd)) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || start > end) {
    return "invalid";
  }
  return { start, end };
}

/**
 * Builds an RFC 6266 compliant `Content-Disposition` value where `filename="..."` is strictly
 * printable ASCII (`\x20-\x7e`, never triggering Node `ERR_INVALID_CHAR` on CJK/non-ASCII names)
 * while preserving the full UTF-8 name in `filename*=UTF-8''...`.
 */
export function buildSafeContentDisposition(disposition: "attachment" | "inline", rawName: string): string {
  const utf8Name = (rawName.replace(/["\\\r\n\u0000-\u001f\u007f]/g, "_").trim() || "deliverable").slice(
    0,
    MAX_SAFE_FILENAME_HEADER_CHARS,
  );
  const asciiRaw = utf8Name.replace(/[^\x20-\x7e]/g, "_").replace(/[";\\]/g, "_");
  const rawExt = extname(utf8Name);
  const asciiExt = /^\.[A-Za-z0-9_-]{1,16}$/.test(rawExt) ? rawExt : "";
  const stem = asciiExt && asciiRaw.endsWith(asciiExt) ? asciiRaw.slice(0, -asciiExt.length) : asciiRaw;
  const hasMeaningfulStem = /[A-Za-z0-9]/.test(stem);
  const asciiFallback = hasMeaningfulStem ? asciiRaw : `deliverable${asciiExt}`;
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`;
}

async function streamHandleRange(
  res: ServerResponse,
  fh: FileHandle,
  opts?: { readonly start: number; readonly end: number },
): Promise<void> {
  await new Promise<void>((resolveStream) => {
    const stream = fh.createReadStream({
      autoClose: false,
      ...(opts ? { start: opts.start, end: opts.end } : {}),
    });
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolveStream();
    };
    const onAbort = () => {
      stream.destroy();
    };
    res.once("close", onAbort);
    stream.once("error", () => {
      res.off("close", onAbort);
      if (!res.writableEnded) res.destroy();
      finish();
    });
    stream.once("close", () => {
      res.off("close", onAbort);
      finish();
    });
    res.once("finish", () => {
      res.off("close", onAbort);
      stream.destroy();
      finish();
    });
    stream.pipe(res);
  });
}

/** Handles direct hostd HTTP static reads at `/v1/deliverables/file/<token>?session=<sessionKey>`. */
export async function handleDeliverableHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  verify: VerifyDeliverableAssetFn,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    return false;
  }
  if (!parsed.pathname.startsWith(`${CHAT_DELIVERABLE_HTTP_PREFIX}/`)) return false;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, X-Pocket-Session");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Disposition");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.end();
    return true;
  }

  const prefix = `${CHAT_DELIVERABLE_HTTP_PREFIX}/file/`;
  if (!parsed.pathname.startsWith(prefix)) {
    res.statusCode = 404;
    res.end();
    return true;
  }

  const rawToken = parsed.pathname.slice(prefix.length);
  if (!rawToken || rawToken.includes("/")) {
    res.statusCode = 403;
    res.end();
    return true;
  }
  let token: string;
  try {
    token = decodeURIComponent(rawToken);
  } catch {
    res.statusCode = 400;
    res.end();
    return true;
  }

  const sessionHeader = typeof req.headers["x-pocket-session"] === "string" ? req.headers["x-pocket-session"] : "";
  const sessionKey = (parsed.searchParams.get("session") ?? sessionHeader).trim();

  let asset: VerifiedDeliverableAsset;
  try {
    asset = await verify({ sessionKey, token });
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "forbidden";
    res.statusCode = code === "not_found" ? 404 : code === "bad_request" ? 400 : 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: code, message: err instanceof Error ? err.message : "forbidden" }));
    return true;
  }

  // Open with O_NOFOLLOW + fstat to close TOCTOU symlink-swap windows between verify and read.
  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let fh: FileHandle;
  try {
    fh = await open(asset.realPath, openFlags);
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    res.statusCode = errno === "ENOENT" ? 404 : 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: errno === "ENOENT" ? "not_found" : "forbidden" }));
    return true;
  }

  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "forbidden" }));
      return true;
    }

    const sizeBytes = st.size;
    const download = parsed.searchParams.get("download") === "1";
    const disposition = download || asset.item.kind === "file" ? "attachment" : "inline";
    res.setHeader("Content-Disposition", buildSafeContentDisposition(disposition, asset.item.fileName));
    res.setHeader("Content-Security-Policy", "sandbox");
    res.setHeader("Content-Type", asset.mime);
    res.setHeader("Accept-Ranges", "bytes");

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, sizeBytes);
      if (range === "invalid") {
        res.statusCode = 416;
        res.setHeader("Content-Range", `bytes */${sizeBytes}`);
        res.end();
        return true;
      }
      if (range) {
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${sizeBytes}`);
        res.setHeader("Content-Length", String(range.end - range.start + 1));
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        await streamHandleRange(res, fh, range);
        return true;
      }
    }

    res.statusCode = 200;
    res.setHeader("Content-Length", String(sizeBytes));
    if (req.method === "HEAD" || sizeBytes === 0) {
      res.end();
      return true;
    }
    await streamHandleRange(res, fh);
    return true;
  } finally {
    await fh.close().catch(() => {});
  }
}
