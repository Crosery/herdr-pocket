/**
 * Canonical user-facing brand display constants for Atmamis.
 *
 * Technical compatibility identifiers — GitHub `RELEASE_REPO`, Android/iOS/Harmony
 * package/bundle IDs, Tauri identifier, `hrp` CLI alias, `~/.config/herdr-pocket`,
 * `~/.local/state/herdr-pocket`, and existing `localStorage` keys — remain anchored
 * so existing users upgrade in place without losing state or sessions.
 */
export const PRODUCT_DISPLAY_NAME = "Atmamis" as const;

export const PRODUCT_LEGACY_NAME = "Herdr Pocket" as const;

export const PRODUCT_RELEASE_TITLE_PREFIX = "Atmamis" as const;
