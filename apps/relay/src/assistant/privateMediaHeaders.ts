/** A private HTTP cache belongs to the browser profile, not to the paired viewer.
 * Keep reuse in the viewer-scoped memory cache only, including partial responses. */
export const PRIVATE_MEDIA_POLICY = Object.freeze({
  csp: "default-src 'none'; sandbox",
  noSniff: "nosniff",
  cacheControl: "private, no-store",
} as const);

export const PRIVATE_MEDIA_HEADERS = Object.freeze({
  "Content-Security-Policy": PRIVATE_MEDIA_POLICY.csp,
  "X-Content-Type-Options": PRIVATE_MEDIA_POLICY.noSniff,
  "Cache-Control": PRIVATE_MEDIA_POLICY.cacheControl,
  "Referrer-Policy": "no-referrer",
  "Vary": "Authorization",
} as const);
