/**
 * Mobile build-time official relay URL resolver.
 *
 * Reads `process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL` (Expo public env var, statically inlined by Metro)
 * with fallback to `process.env.OFFICIAL_RELAY_URL`, and delegates strict HTTPS + placeholder-domain
 * validation to `@herdr-pocket/protocol`.
 */
import { isSameOfficialRelayServer, normalizeOfficialRelayUrl } from "@herdr-pocket/protocol";

export function getMobileOfficialRelayUrl(rawOverride?: string | null): string {
  if (rawOverride !== undefined) return normalizeOfficialRelayUrl(rawOverride);
  // Keep static property access on `EXPO_PUBLIC_OFFICIAL_RELAY_URL` so Expo/Babel inlines it in mobile bundles.
  const expoEnv = typeof process !== "undefined" ? process.env?.EXPO_PUBLIC_OFFICIAL_RELAY_URL : undefined;
  const fallbackEnv = typeof process !== "undefined" ? process.env?.OFFICIAL_RELAY_URL : undefined;
  return normalizeOfficialRelayUrl(expoEnv) || normalizeOfficialRelayUrl(fallbackEnv);
}

/** Normalized Expo build-time official relay URL, or empty string when unset/rejected. */
export const MOBILE_OFFICIAL_RELAY_URL: string = getMobileOfficialRelayUrl();

/** True when a valid non-placeholder official relay URL is active for this mobile build. */
export function isMobileOfficialRelayConfigured(rawOverride?: string | null): boolean {
  return getMobileOfficialRelayUrl(rawOverride).length > 0;
}

/** True when `currentServer` already matches the configured official mobile relay URL. */
export function isUsingMobileOfficialRelay(
  currentServer?: string | null,
  rawOfficialOverride?: string | null,
): boolean {
  return isSameOfficialRelayServer(currentServer, getMobileOfficialRelayUrl(rawOfficialOverride));
}
