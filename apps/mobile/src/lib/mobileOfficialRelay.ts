/**
 * Mobile build-time official relay URL resolver.
 *
 * Reads `process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL` (Expo public env var) and delegates
 * strict HTTPS + placeholder-domain validation to `@herdr-pocket/protocol`.
 */
import { normalizeOfficialRelayUrl } from "@herdr-pocket/protocol";

export function getMobileOfficialRelayUrl(rawOverride?: string | null): string {
  if (rawOverride !== undefined) return normalizeOfficialRelayUrl(rawOverride);
  const rawEnv = typeof process !== "undefined" ? process.env?.EXPO_PUBLIC_OFFICIAL_RELAY_URL : undefined;
  return normalizeOfficialRelayUrl(rawEnv);
}

/** Normalized Expo build-time official relay URL, or empty string when unset/rejected. */
export const MOBILE_OFFICIAL_RELAY_URL: string = getMobileOfficialRelayUrl();

/** True when a valid non-placeholder official relay URL is active for this mobile build. */
export function isMobileOfficialRelayConfigured(rawOverride?: string | null): boolean {
  return getMobileOfficialRelayUrl(rawOverride).length > 0;
}
