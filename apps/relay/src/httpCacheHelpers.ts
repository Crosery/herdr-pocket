import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PRIVATE_MEDIA_HEADERS } from "./assistant/privateMediaHeaders.ts";

/** Computes a deterministic quoted strong ETag (`"<sha256-24hex>"`) without leaking payload content. */
export function computeContentEtag(data: Buffer | Uint8Array | string): string {
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 24);
  return `"${hash}"`;
}

/** RFC 9110 weak/strong comparison against a comma-separated `If-None-Match` header list. */
export function matchesIfNoneMatch(ifNoneMatchHeader: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(",") : ifNoneMatchHeader;
  const target = stripWeakPrefix(etag.trim());
  if (!target) return false;
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeakPrefix(candidate) === target) return true;
  }
  return false;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") || tag.startsWith("w/") ? tag.slice(2).trim() : tag;
}

/**
 * Serves JSON with deterministic `ETag` and `304 Not Modified` (0-byte body) when the client's
 * `If-None-Match` matches the current payload. Preserves `private, no-cache` + `Vary: Authorization`
 * so responses never leak across viewers or shared proxies.
 */
export function sendConditionalJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const json = JSON.stringify(body);
  const buf = Buffer.from(json, "utf8");
  const etag = computeContentEtag(buf);
  const baseHeaders: Record<string, string | number> = {
    ETag: etag,
    "Cache-Control": "private, no-cache",
    Vary: "Authorization",
  };
  if (status === 200 && matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  res.writeHead(status, {
    ...baseHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.byteLength,
  });
  res.end(req.method === "HEAD" ? undefined : buf);
}

/**
 * Serves authenticated private binary media/attachments with content `ETag` + `304 Not Modified`
 * while preserving 100% of `PRIVATE_MEDIA_HEADERS` (`Cache-Control: private, no-store`, CSP, nosniff).
 */
export function sendConditionalPrivateAttachment(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { mime: string; bytes: Buffer | Uint8Array; cacheId?: string },
): void {
  const etag = opts.cacheId
    ? `"att-${opts.cacheId.replace(/[^a-zA-Z0-9._-]/g, "")}-${opts.bytes.byteLength}"`
    : computeContentEtag(opts.bytes);
  if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
    res.writeHead(304, { ETag: etag, ...PRIVATE_MEDIA_HEADERS });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": opts.mime,
    "Content-Length": opts.bytes.byteLength,
    ETag: etag,
    ...PRIVATE_MEDIA_HEADERS,
  });
  res.end(req.method === "HEAD" ? undefined : opts.bytes);
}
