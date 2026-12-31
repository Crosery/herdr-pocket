/**
 * Official relay default URL normalization and build-time injection guard.
 *
 * Build systems inject `__POCKET_OFFICIAL_RELAY_URL__` (Desktop/Web/Harmony via Vite `define`)
 * or pass `process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL` (Mobile) into `normalizeOfficialRelayUrl`.
 * Open-source and unconfigured builds leave it empty so self-hosted mode stays primary.
 */

declare const __POCKET_OFFICIAL_RELAY_URL__: string | undefined;
declare const __ATMAMIS_OFFICIAL_RELAY_URL__: string | undefined;

/** User-facing official node title shown on Desktop, Mobile, and H5 onboarding. */
export const OFFICIAL_RELAY_DISPLAY_NAME = "Atmamis 官方服务器（香港高速节点）" as const;
/** Compact region badge shown beside the official server heading. */
export const OFFICIAL_RELAY_REGION_BADGE = "香港高速节点" as const;
/** Ordered build-time environment variable names checked by Desktop/Mobile/CI pipelines. */
export const OFFICIAL_RELAY_ENV_KEYS = [
  "VITE_POCKET_OFFICIAL_RELAY_URL",
  "VITE_OFFICIAL_RELAY_URL",
  "EXPO_PUBLIC_OFFICIAL_RELAY_URL",
  "OFFICIAL_RELAY_URL",
] as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const PLACEHOLDER_DOMAINS = ["example.com", "example.org", "example.net"] as const;
const PLACEHOLDER_TLDS = ["example", "invalid", "test"] as const;
const PLACEHOLDER_EXACT_HOSTS = new Set([
  "relay.local",
  "pocket.local",
  "0.0.0.0",
  "[::]",
  "::",
]);
const PLACEHOLDER_HOST_KEYWORDS = [
  "placeholder",
  "your-relay",
  "your-domain",
  "your-server",
  "change-me",
  "changeme",
  "replace-me",
  "replaceme",
  "todo",
] as const;

function stripTrailingDots(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "");
}

function isPlaceholderRelayHost(rawHostname: string): boolean {
  const host = stripTrailingDots(rawHostname);
  if (!host) return true;
  if (LOOPBACK_HOSTS.has(host)) return false;
  if (PLACEHOLDER_EXACT_HOSTS.has(host)) return true;

  for (const domain of PLACEHOLDER_DOMAINS) {
    if (host === domain || host.endsWith("." + domain)) return true;
  }
  for (const tld of PLACEHOLDER_TLDS) {
    if (host === tld || host.endsWith("." + tld)) return true;
  }
  for (const keyword of PLACEHOLDER_HOST_KEYWORDS) {
    if (host.includes(keyword)) return true;
  }

  // Public official relays must have at least one dot (loopback already allowed above).
  if (!host.includes(".")) return true;
  const labels = host.split(".");
  if (labels.some((label) => !label)) return true;
  return false;
}

/**
 * Normalizes a candidate official relay URL.
 *
 * Accepts only:
 * - `https://` URLs with a non-placeholder host, or
 * - `http://` URLs on loopback (`localhost`, `127.0.0.1`, `[::1]`) for local development.
 *
 * Strips trailing slashes and rejects credentials, query strings, fragments, invite/auth paths,
 * and placeholder domains (`example.com/.org/.net`, `*.example`, `*.invalid`, `*.test`, etc.).
 */
export function normalizeOfficialRelayUrl(raw?: string | null): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || /[\\\s?#@]/.test(trimmed)) return "";
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return "";
    const host = stripTrailingDots(url.hostname);
    const isLoopback = LOOPBACK_HOSTS.has(host);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) return "";
    if (isPlaceholderRelayHost(host)) return "";
    if (/\/(?:p|v1\/auth)\//i.test(url.pathname) || /%(?:2f|5c|00)/i.test(url.pathname)) return "";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * Resolves the normalized official relay URL from a build/runtime environment record,
 * checking `VITE_POCKET_OFFICIAL_RELAY_URL`, `VITE_OFFICIAL_RELAY_URL`,
 * `EXPO_PUBLIC_OFFICIAL_RELAY_URL`, and `OFFICIAL_RELAY_URL` in priority order.
 */
export function resolveOfficialRelayBuildEnv(
  env: Record<string, string | undefined> | undefined,
): string {
  if (!env) return "";
  for (const key of OFFICIAL_RELAY_ENV_KEYS) {
    const normalized = normalizeOfficialRelayUrl(env[key]);
    if (normalized) return normalized;
  }
  return "";
}

/**
 * Reads the normalized official relay URL from an explicit override or the build-time
 * `__POCKET_OFFICIAL_RELAY_URL__` / `__ATMAMIS_OFFICIAL_RELAY_URL__` global. Returns `""` when uninjected or rejected.
 */
export function readOfficialRelayUrl(rawOverride?: string | null): string {
  if (rawOverride !== undefined) return normalizeOfficialRelayUrl(rawOverride);
  const injected = typeof __POCKET_OFFICIAL_RELAY_URL__ === "string"
    ? __POCKET_OFFICIAL_RELAY_URL__
    : typeof __ATMAMIS_OFFICIAL_RELAY_URL__ === "string"
      ? __ATMAMIS_OFFICIAL_RELAY_URL__
      : "";
  return normalizeOfficialRelayUrl(injected);
}

/** Normalized build-time official relay URL, or empty string when not set. */
export const OFFICIAL_RELAY_URL: string = readOfficialRelayUrl();

/** Returns true when a valid non-placeholder official relay URL is active. */
export function isOfficialRelayConfigured(rawOverride?: string | null): boolean {
  return readOfficialRelayUrl(rawOverride).length > 0;
}

/** True when `currentServer` points to the same normalized official relay origin and base path. */
export function isSameOfficialRelayServer(
  currentServer?: string | null,
  officialServer?: string | null,
): boolean {
  const a = normalizeOfficialRelayUrl(currentServer);
  const b = officialServer !== undefined ? normalizeOfficialRelayUrl(officialServer) : readOfficialRelayUrl();
  return Boolean(a && b && a === b);
}
