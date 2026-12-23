/** Strict RFC 7064 STUN URI normalization & validation shared by protocol, relay, and hostd. */
export const STUN_URL_MAX_LENGTH = 256;
export const STUN_URL_MAX_LIST_SIZE = 8;
export const STUN_URL_MIN_PORT = 1;
export const STUN_URL_MAX_PORT = 65535;

const STUN_FORBIDDEN_CHAR_RE = /[\u0000-\u0020\u007f/?#@\\]/;
const STUN_STRICT_PORT_RE = /^[1-9]\d{0,4}$/;
const STUN_IPV4_SHAPED_RE = /^\d+(?:\.\d+)*$/;
const STUN_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isStrictIpv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function isStrictIpv6Literal(host: string): boolean {
  if (!host || host.length > 45 || /[^0-9a-f:.]/.test(host)) return false;
  const dc = host.indexOf("::");
  if (dc !== -1 && host.indexOf("::", dc + 2) !== -1) return false;
  const countGroups = (part: string): number => {
    if (!part) return 0;
    const tokens = part.split(":");
    let groups = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !isStrictIpv4Literal(tok)) return -1;
        groups += 2;
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        groups += 1;
      } else {
        return -1;
      }
    }
    return groups;
  };
  if (dc >= 0) {
    const left = countGroups(host.slice(0, dc));
    const right = countGroups(host.slice(dc + 2));
    return left >= 0 && right >= 0 && left + right < 8;
  }
  return countGroups(host) === 8;
}

function isStrictDnsHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.some((label) => !STUN_DNS_LABEL_RE.test(label))) return false;
  return !/^\d+$/.test(labels[labels.length - 1]!);
}

function parseStrictPort(raw: string): number | null {
  if (!STUN_STRICT_PORT_RE.test(raw)) return null;
  const port = Number(raw);
  return port >= STUN_URL_MIN_PORT && port <= STUN_URL_MAX_PORT ? port : null;
}

/**
 * Validates and normalizes a `stun:` URI per RFC 7064:
 * - Only accepts `stun:<host|ipv4|[ipv6]>[:1..65535]` (rejects `/`, `?`, `#`, `@`, whitespace, control chars)
 * - Normalizes scheme and host to lowercase and caps length at `STUN_URL_MAX_LENGTH` (256 chars)
 */
export function normalizeStunUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > STUN_URL_MAX_LENGTH || STUN_FORBIDDEN_CHAR_RE.test(trimmed)) return null;
  if (!/^stun:/i.test(trimmed)) return null;
  const authority = trimmed.slice(5);
  if (!authority) return null;

  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 2) return null;
    const host = authority.slice(1, close).toLowerCase();
    if (!isStrictIpv6Literal(host)) return null;
    const rest = authority.slice(close + 1);
    if (!rest) return `stun:[${host}]`;
    if (!rest.startsWith(":")) return null;
    const port = parseStrictPort(rest.slice(1));
    return port !== null ? `stun:[${host}]:${port}` : null;
  }

  const colon = authority.indexOf(":");
  if (colon !== -1 && authority.indexOf(":", colon + 1) !== -1) return null;
  const host = (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
  const validHost = STUN_IPV4_SHAPED_RE.test(host) ? isStrictIpv4Literal(host) : isStrictDnsHostname(host);
  if (!validHost) return null;
  if (colon < 0) return `stun:${host}`;
  const port = parseStrictPort(authority.slice(colon + 1));
  return port !== null ? `stun:${host}:${port}` : null;
}

/** Normalizes, deduplicates, and caps a list of `stun:` URIs (`<= STUN_URL_MAX_LIST_SIZE`). */
export function normalizeStunUrlList(list: readonly unknown[] | undefined, maxItems = STUN_URL_MAX_LIST_SIZE): string[] {
  if (!list?.length || maxItems <= 0) return [];
  const cap = Math.min(STUN_URL_MAX_LIST_SIZE, Math.floor(maxItems));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const norm = normalizeStunUrl(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= cap) break;
  }
  return out;
}
