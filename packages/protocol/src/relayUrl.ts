/**
 * Reverse-Proxy Subpath-Safe Relay URL Resolution (Shift Left Layer 1).
 *
 * Eliminates the `new URL("/v1/...", "https://host/pocket/")` pitfall where a
 * leading slash silently drops the reverse-proxy mount prefix (`/pocket`).
 *
 * Security & correctness invariants:
 * - Preserves single- and multi-segment subpaths (`/pocket`, `/a/b`, with or
 *   without trailing slash) as well as root bases (`https://pocket.example.com`).
 * - Avoids double-prefixing when `pathOrUrl` already begins with the base subpath
 *   on a path-segment boundary (`basePath` or `${basePath}/...`).
 * - Accepts same-origin absolute `http(s)` URLs matching `serverBaseUrl`'s origin.
 * - Strictly rejects (returns `null`) cross-origin URLs, protocol-relative URLs
 *   (`//evil.example.com/...`), backslash authority tricks (`/\evil.example.com`),
 *   embedded credentials, non-HTTP(S) schemes (`javascript:`, `data:`, `file:`),
 *   path traversal escaping outside `serverBaseUrl`'s subpath, empty strings, and
 *   malformed URLs.
 */

const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const AUTHORITY_PREFIX_RE = /^[/\\]{2,}|^\/\\|^\\/;

function parseHttpBase(serverBaseUrl: string): { origin: string; basePath: string } | null {
  const trimmed = typeof serverBaseUrl === "string" ? serverBaseUrl.trim() : "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return { origin: parsed.origin, basePath };
}

function hasPathPrefix(pathname: string, basePath: string): boolean {
  if (!basePath) return true;
  return pathname === basePath || pathname.startsWith(`${basePath}/`);
}

/**
 * Resolves a Relay relative path, root-relative path, or same-origin absolute URL
 * against `serverBaseUrl` while preserving reverse-proxy mount subpaths.
 * Returns `null` for invalid, non-HTTP(S), protocol-relative, or cross-origin inputs.
 */
export function resolveRelaySubpathUrl(serverBaseUrl: string, pathOrUrl: string): string | null {
  const base = parseHttpBase(serverBaseUrl);
  if (!base) return null;

  const target = typeof pathOrUrl === "string" ? pathOrUrl.trim() : "";
  if (!target || AUTHORITY_PREFIX_RE.test(target)) {
    return null;
  }

  // Absolute URL with explicit scheme: allow ONLY same-origin http(s) without embedded creds.
  if (SCHEME_PREFIX_RE.test(target)) {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.origin !== base.origin) {
      return null;
    }
    return parsed.toString();
  }

  // Root-relative path (`/v1/...` or already prefixed `/pocket/v1/...`):
  // resolve against origin first to normalize dots and reject authority confusion,
  // then prepend `basePath` unless already present on a segment boundary.
  if (target.startsWith("/")) {
    let rel: URL;
    try {
      rel = new URL(target, base.origin);
    } catch {
      return null;
    }
    if (rel.origin !== base.origin) {
      return null;
    }
    const finalPathname =
      base.basePath && !hasPathPrefix(rel.pathname, base.basePath)
        ? `${base.basePath}${rel.pathname}`
        : rel.pathname;
    return `${base.origin}${finalPathname}${rel.search}${rel.hash}`;
  }

  // Plain relative path (`v1/...` or `search`): resolve within `${origin}${basePath}/`
  // and ensure normalized pathname stays within `basePath` (no `../` escape).
  let rel: URL;
  try {
    rel = new URL(target, `${base.origin}${base.basePath}/`);
  } catch {
    return null;
  }
  if (rel.origin !== base.origin || !hasPathPrefix(rel.pathname, base.basePath)) {
    return null;
  }
  return rel.toString();
}
