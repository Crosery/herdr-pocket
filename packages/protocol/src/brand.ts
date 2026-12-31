/**
 * Canonical brand display constants, dual-read environment helpers, and release asset naming for Atmamis.
 *
 * Compatibility policy:
 * - Config directory prefers `~/.config/atmamis` (`%APPDATA%\atmamis`), with one-time non-destructive copy
 *   migration from `~/.config/herdr-pocket` when present; state directory prefers `~/.local/state/atmamis`
 *   with read-through fallback to `~/.local/state/herdr-pocket`.
 * - Environment variables prefer `ATMAMIS_*` and fall back to legacy `HERDR_POCKET_*`.
 * - Release assets default to `atmamis-<version>*` while parsers and updaters accept both `atmamis-*`
 *   and legacy `herdr-pocket-*` so existing clients upgrade smoothly.
 * - Technical anchors — npm package scopes, Android/iOS/Harmony/Tauri bundle IDs, `hrp` CLI alias,
 *   and existing `localStorage` keys — remain unchanged in place; `RELEASE_REPO` uses `atmamis/atmamis`
 *   with dual-repo fallback compatibility for legacy `Crosery/herdr-pocket`.
 */
export const PRODUCT_DISPLAY_NAME = "Atmamis" as const;

export const PRODUCT_LEGACY_NAME = "Herdr Pocket" as const;

export const PRODUCT_RELEASE_TITLE_PREFIX = "Atmamis" as const;

export const PRODUCT_SLUG = "atmamis" as const;

export const PRODUCT_LEGACY_SLUG = "herdr-pocket" as const;

export const ASSET_PREFIX = "atmamis" as const;

export const ASSET_LEGACY_PREFIX = "herdr-pocket" as const;

export const ASSET_PREFIXES = [ASSET_PREFIX, ASSET_LEGACY_PREFIX] as const;

export const ENV_PREFIX = "ATMAMIS_" as const;

export const ENV_LEGACY_PREFIX = "HERDR_POCKET_" as const;

export type BrandEnvRecord = Record<string, string | undefined>;

function defaultEnv(): BrandEnvRecord {
  const g = globalThis as { process?: { env?: BrandEnvRecord } };
  return g.process?.env ?? {};
}

/**
 * Reads an environment variable by suffix (`"MIRROR"`, `"HOME"`, `"UPDATE_CHECK"`, ...),
 * preferring `ATMAMIS_<suffix>` and falling back to legacy `HERDR_POCKET_<suffix>`.
 * Returns both the winning variable name and its raw non-empty value, or `undefined`.
 */
export function brandEnvEntry(
  suffix: string,
  env: BrandEnvRecord = defaultEnv(),
): { name: string; value: string } | undefined {
  const clean = suffix.replace(/^(?:ATMAMIS_|HERDR_POCKET_)/, "");
  for (const name of [`${ENV_PREFIX}${clean}`, `${ENV_LEGACY_PREFIX}${clean}`]) {
    const val = env[name];
    if (typeof val === "string" && val.trim() !== "") return { name, value: val };
  }
  return undefined;
}

/** Reads `ATMAMIS_<suffix>` first, falling back to `HERDR_POCKET_<suffix>` when unset or blank. */
export function brandEnv(suffix: string, env: BrandEnvRecord = defaultEnv()): string | undefined {
  return brandEnvEntry(suffix, env)?.value;
}

/** Returns `[ATMAMIS_<suffix>, HERDR_POCKET_<suffix>]` for any suffix or full env variable name. */
export function brandEnvAliases(nameOrSuffix: string): readonly [string, string] {
  const clean = nameOrSuffix.replace(/^(?:ATMAMIS_|HERDR_POCKET_)/, "");
  return [`${ENV_PREFIX}${clean}`, `${ENV_LEGACY_PREFIX}${clean}`] as const;
}

/** True when a release artifact filename uses either the current `atmamis-` or legacy `herdr-pocket-` prefix. */
export function isAtmamisAssetPrefix(fileName: string): boolean {
  return fileName.startsWith(`${ASSET_PREFIX}-`) || fileName.startsWith(`${ASSET_LEGACY_PREFIX}-`);
}

/** Legacy Android release APK filename (`herdr-pocket-<version>-android-arm64.apk`). */
export function legacyApkAssetName(version: string): string {
  return `${ASSET_LEGACY_PREFIX}-${version.trim().replace(/^v/i, "")}-android-arm64.apk`;
}

/** Canonical server+host tarball filename (`atmamis-<version>.tar.gz`). */
export function bundleAssetName(version: string): string {
  return `${ASSET_PREFIX}-${version.trim().replace(/^v/i, "")}.tar.gz`;
}

/** Legacy server+host tarball filename (`herdr-pocket-<version>.tar.gz`). */
export function legacyBundleAssetName(version: string): string {
  return `${ASSET_LEGACY_PREFIX}-${version.trim().replace(/^v/i, "")}.tar.gz`;
}

export const RELEASE_CHANNEL_ASSET_SUFFIXES = {
  "android-arm64": "-android-arm64.apk",
  "ios-arm64": "-ios-arm64.ipa",
  "harmonyos-arm64": "-harmonyos-arm64.hap",
  "macos-arm64": "-macos-arm64.dmg",
  "macos-x64": "-macos-x64.dmg",
  "windows-x64-setup": "-windows-x64-setup.exe",
  "windows-x64-msi": "-windows-x64.msi",
  "linux-x64-appimage": "-linux-x64.AppImage",
  "linux-x64-deb": "-linux-x64.deb",
  bundle: ".tar.gz",
} as const;

export type BrandReleaseChannelId = keyof typeof RELEASE_CHANNEL_ASSET_SUFFIXES;

const SEMVER_ASSET_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ADAPTIVE_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Builds a release artifact filename for `channel` using `atmamis` (default) or legacy `herdr-pocket`. */
export function releaseAssetNameForChannel(
  version: string,
  channel: BrandReleaseChannelId,
  prefix: string = ASSET_PREFIX,
): string {
  return `${prefix}-${version.trim().replace(/^v/i, "")}${RELEASE_CHANNEL_ASSET_SUFFIXES[channel]}`;
}

/** Returns `[canonical atmamis-*, legacy herdr-pocket-*]` candidate filenames for a channel and version. */
export function releaseAssetCandidatesForChannel(
  version: string,
  channel: BrandReleaseChannelId,
): readonly [string, string] {
  return [
    releaseAssetNameForChannel(version, channel, ASSET_PREFIX),
    releaseAssetNameForChannel(version, channel, ASSET_LEGACY_PREFIX),
  ] as const;
}

function prefixRank(prefix: string): number {
  if (prefix === ASSET_PREFIX) return 0;
  if (prefix === ASSET_LEGACY_PREFIX) return 2;
  return 1;
}

/** Parses a filename against `channel`, recognizing `atmamis-`, legacy `herdr-pocket-`, and any safe future brand slug. */
export function parseBrandChannelAsset(
  rawFileName: string,
  channel: BrandReleaseChannelId,
): { prefix: string; version: string; fileName: string } | null {
  const trimmed = rawFileName.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\") || /[\x00-\x1f\x7f\s?#%]/.test(trimmed)) {
    return null;
  }
  const fileName = trimmed.split("/").pop() ?? "";
  const suffix = RELEASE_CHANNEL_ASSET_SUFFIXES[channel];
  if (!fileName.endsWith(suffix)) return null;
  const stem = fileName.slice(0, fileName.length - suffix.length);
  for (let idx = stem.indexOf("-"); idx > 0; idx = stem.indexOf("-", idx + 1)) {
    const prefix = stem.slice(0, idx);
    const version = stem.slice(idx + 1);
    if (ADAPTIVE_PREFIX_RE.test(prefix) && SEMVER_ASSET_RE.test(version)) {
      return { prefix, version, fileName };
    }
  }
  return null;
}

/**
 * Picks the best matching asset for `channel` from a GitHub release asset list, preferring
 * `atmamis-*`, then any newer safe brand slug, then legacy `herdr-pocket-*`.
 */
export function pickPreferredChannelAsset<T extends { name?: string | null }>(
  assets: readonly T[],
  channel: BrandReleaseChannelId,
  expectedVersion?: string,
): { asset: T; version: string; fileName: string; prefix: string } | null {
  const cleanExpected = expectedVersion?.trim().replace(/^v/i, "");
  let best: { asset: T; version: string; fileName: string; prefix: string; rank: number } | null = null;
  for (const asset of assets) {
    if (!asset?.name) continue;
    const parsed = parseBrandChannelAsset(asset.name, channel);
    if (!parsed) continue;
    if (cleanExpected && parsed.version !== cleanExpected) continue;
    const rank = prefixRank(parsed.prefix);
    if (!best || rank < best.rank) {
      best = { asset, version: parsed.version, fileName: parsed.fileName, prefix: parsed.prefix, rank };
      if (rank === 0) break;
    }
  }
  return best ? { asset: best.asset, version: best.version, fileName: best.fileName, prefix: best.prefix } : null;
}

/**
 * Picks the best matching entry for `channel` from a `SHA256SUMS` map, preferring
 * `atmamis-*`, then any newer safe brand slug, then legacy `herdr-pocket-*`.
 */
export function pickPreferredChannelAssetFromSums(
  sums: Record<string, string>,
  channel: BrandReleaseChannelId,
  expectedVersion?: string,
): { fileName: string; version: string; sha256: string; prefix: string } | null {
  const cleanExpected = expectedVersion?.trim().replace(/^v/i, "");
  let best: { fileName: string; version: string; sha256: string; prefix: string; rank: number } | null = null;
  for (const [rawName, sha256] of Object.entries(sums)) {
    const parsed = parseBrandChannelAsset(rawName, channel);
    if (!parsed || !sha256) continue;
    if (cleanExpected && parsed.version !== cleanExpected) continue;
    const rank = prefixRank(parsed.prefix);
    if (!best || rank < best.rank) {
      best = { fileName: parsed.fileName, version: parsed.version, sha256, prefix: parsed.prefix, rank };
      if (rank === 0) break;
    }
  }
  return best ? { fileName: best.fileName, version: best.version, sha256: best.sha256, prefix: best.prefix } : null;
}

export const LEGACY_RELEASE_REPO = "Crosery/herdr-pocket" as const;

export const LEGACY_RELEASE_REPOS = [LEGACY_RELEASE_REPO, "Crosery/atmamis"] as const;

export const ALLOWED_RELEASE_REPOS = ["atmamis/atmamis", ...LEGACY_RELEASE_REPOS] as const;

/** True when `repo` matches `atmamis/atmamis` or a legacy transition alias (`Crosery/herdr-pocket`, `Crosery/atmamis`). */
export function isAllowedReleaseRepo(repo: string): boolean {
  const clean = repo.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
  return clean === "atmamis/atmamis" || clean === "crosery/atmamis" || clean === "crosery/herdr-pocket";
}

/**
 * Returns ordered repository candidates for transition fallback.
 * Official repo values try primary first then the sibling alias; custom fork repos are never rewritten.
 */
export function releaseRepoCandidates(primaryRepo = "atmamis/atmamis"): string[] {
  const clean = primaryRepo.trim().replace(/^\/+|\/+$/g, "");
  const low = clean.toLowerCase();
  if (low === "atmamis/atmamis") return [clean, LEGACY_RELEASE_REPO];
  if (low === "crosery/herdr-pocket" || low === "crosery/atmamis") return [clean, "atmamis/atmamis"];
  return clean ? [clean] : ["atmamis/atmamis", LEGACY_RELEASE_REPO];
}

/**
 * Rewrites an official GitHub release/API/raw URL (direct or mirror-prefixed) between
 * `atmamis/atmamis` and legacy `Crosery/herdr-pocket` / `Crosery/atmamis`. Returns `null` for non-official repos.
 */
export function alternateReleaseUrl(rawUrl: string): string | null {
  const atmamisRe =
    /((?:https:\/\/(?:github\.com|raw\.githubusercontent\.com|api\.github\.com\/repos)|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/repos)\/)atmamis\/atmamis(?=\/|@|$)/i;
  if (atmamisRe.test(rawUrl)) return rawUrl.replace(atmamisRe, `$1${LEGACY_RELEASE_REPO}`);
  const legacyRe =
    /((?:https:\/\/(?:github\.com|raw\.githubusercontent\.com|api\.github\.com\/repos)|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/repos)\/)crosery\/(?:herdr-pocket|atmamis)(?=\/|@|$)/i;
  if (legacyRe.test(rawUrl)) return rawUrl.replace(legacyRe, "$1atmamis/atmamis");
  return null;
}

/**
 * Validates that a release download / metadata / API URL points to `atmamis/atmamis`
 * or legacy `Crosery/herdr-pocket` / `Crosery/atmamis` (directly or through a mirror prefix) without path traversal.
 */
export function isAllowedReleaseUrl(rawUrl: string): boolean {
  if (!rawUrl || /[\s\\]/.test(rawUrl)) return false;
  const pathPart = rawUrl.split(/[?#]/)[0] ?? "";
  if (
    pathPart.split("/").some((seg) => {
      const normalized = seg.replace(/%2e/gi, ".");
      return normalized === "." || normalized === "..";
    })
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) return false;
  if (parsed.username || parsed.password || parsed.hash) return false;
  const m =
    /^((?:https?:\/\/[^/]+\/(?:[^?#]*\/)?))?https:\/\/(github\.com|api\.github\.com\/repos|raw\.githubusercontent\.com)\/([^/?#]+\/[^/?#]+)(?:\/|$)/i.exec(
      rawUrl,
    );
  if (!m) return false;
  const prefix = m[1] ?? "";
  if (prefix) {
    const schemeEnd = prefix.indexOf("://");
    if (schemeEnd < 0 || prefix.slice(schemeEnd + 3).includes("://")) return false;
  }
  if (m[2]!.toLowerCase() !== "api.github.com/repos" && parsed.search) return false;
  return isAllowedReleaseRepo(m[3]!);
}
