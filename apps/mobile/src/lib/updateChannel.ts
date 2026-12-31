/**
 * Pure React-Native-free update channel logic for the Mobile app.
 * Shared by `lib/update.ts`, `components/UpdatePrompt.tsx`, and Node unit tests.
 */
import {
  RELEASE_REPO,
  RELEASES_PAGE,
  apkAssetName,
  compareVersions,
  effectiveUpdateChannel,
  isPrereleaseVersion,
  isReleaseEligibleForChannel,
  parseReleaseManifest,
  parseVersion,
  pickPreferredChannelAsset,
  releaseAssetNameForChannel,
  releaseAssetUrl,
  resolveChannelFromManifest,
  resolvePreferredAssetFileName,
  shouldAutoPromptUpdate,
  type UpdateChannel,
} from "@herdr-pocket/protocol";

export interface MobileReleaseCandidate {
  version: string;
  url: string;
  fileName: string;
  /** Wire fallback filename (e.g. legacy `herdr-pocket-*`) tried when preferred brand alias returns 404. */
  fallbackFileName?: string;
  size: number;
  sha256?: string;
  page: string;
  notes: string;
  prerelease?: boolean;
  channel?: UpdateChannel;
}

export interface GithubReleaseListItem {
  draft?: boolean;
  prerelease?: boolean;
  tag_name?: string;
  html_url?: string;
  body?: string;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    size?: number;
    digest?: string | null;
  }>;
}

/** Drops headings and markdown marks; keeps a few lines for a quick look. */
export function shortReleaseNotes(body: unknown): string {
  if (typeof body !== "string") return "";
  return body
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => l.replace(/^\s*[-*+]\s+|\*\*|`/g, "").trim())
    .filter(Boolean)
    .slice(0, 4)
    .join("\n")
    .slice(0, 280);
}

/** Effective mobile update channel (`"beta"` if opted in or running a pre-release build, else `"stable"`). */
export function activeMobileUpdateChannel(configured: unknown, currentVersion: string): UpdateChannel {
  return effectiveUpdateChannel(configured, currentVersion);
}

/** Builds the Relay latest-release lookup URL for the requested update channel. */
export function buildRelayLatestUrl(server: string, channel: UpdateChannel): string {
  const base = server.trim().replace(/\/+$/, "");
  return `${base}/v1/releases/latest${channel === "beta" ? "?channel=beta" : ""}`;
}

/**
 * Gate for Mobile's automatic UpdatePrompt modal.
 * - Mobile auto-update reminders default OFF (`autoPromptEnabled = false` in Settings); when omitted
 *   by pure channel callers, defaults to `true` to preserve existing channel eligibility checks.
 * - Stable-channel users NEVER receive an automatic popup for Beta pre-releases.
 */
export function shouldShowMobileAutoPrompt(opts: {
  release: MobileReleaseCandidate | null | undefined;
  phase: string;
  promptedVersion: string | null | undefined;
  channel: UpdateChannel;
  currentVersion: string;
  autoPromptEnabled?: boolean;
}): boolean {
  const { release, phase, promptedVersion, channel, currentVersion, autoPromptEnabled = true } = opts;
  if (!autoPromptEnabled) return false;
  if (!release || !release.url || phase !== "available") return false;
  if (promptedVersion === release.version) return false;
  return shouldAutoPromptUpdate({
    candidateVersion: release.version,
    currentVersion,
    channel,
    isPrerelease: release.prerelease,
  });
}

/**
 * Whether an incoming WebSocket `release_update` / `welcome.latestRelease` hint should trigger
 * a background update check on this phone.
 */
export function shouldAcceptMobilePushNotification(opts: {
  version: string | undefined;
  currentVersion: string;
  knownReleaseVersion?: string | null;
  channel: UpdateChannel;
}): boolean {
  const parsed = parseVersion(opts.version);
  if (!parsed) return false;
  if (!isReleaseEligibleForChannel(parsed.raw, opts.channel)) return false;
  if (compareVersions(parsed.raw, opts.currentVersion) <= 0) return false;
  if (opts.knownReleaseVersion && compareVersions(parsed.raw, opts.knownReleaseVersion) <= 0) return false;
  return true;
}

/** Resolves the Android APK entry from a parsed `RELEASE-MANIFEST.json`, enforcing channel eligibility. */
export function manifestToAndroidRelease(
  manifest: ReturnType<typeof parseReleaseManifest>,
  channel: UpdateChannel,
  notes = "",
): MobileReleaseCandidate | null {
  const entry = resolveChannelFromManifest(manifest, "android-arm64");
  if (!entry) return null;
  if (!isReleaseEligibleForChannel(entry.version, channel)) return null;
  const fileName = resolvePreferredAssetFileName(entry);
  const fallbackFileName = entry.fileName !== fileName ? entry.fileName : undefined;
  return {
    version: entry.version,
    url: releaseAssetUrl(entry.version, fileName),
    fileName,
    ...(fallbackFileName ? { fallbackFileName } : {}),
    size: entry.size ?? 0,
    sha256: entry.sha256,
    page: `https://github.com/${RELEASE_REPO}/releases/tag/${entry.tag}`,
    notes,
    prerelease: isPrereleaseVersion(entry.version),
    channel,
  };
}

/**
 * Selects the highest-SemVer eligible Android APK release from a GitHub Releases API listing.
 * - `"stable"`: ignores drafts and all pre-releases (`prerelease: true` or `-beta.*` version).
 * - `"beta"`: considers both pre-releases and stable releases and picks the highest SemVer.
 */
export function selectAndroidReleaseFromGithubList(
  list: readonly GithubReleaseListItem[],
  channel: UpdateChannel,
): MobileReleaseCandidate | null {
  let best: MobileReleaseCandidate | null = null;
  for (const json of list) {
    if (!json || json.draft) continue;
    const tagParsed = parseVersion(json.tag_name ?? "");
    const tagVersion = tagParsed?.raw ?? "";
    const assets = json.assets ?? [];
    const downloadable = assets.filter((a) => Boolean(a.name && a.browser_download_url));
    const picked =
      (tagVersion ? pickPreferredChannelAsset(downloadable, "android-arm64", tagVersion) : null) ??
      pickPreferredChannelAsset(downloadable, "android-arm64");
    const downloadUrl = picked?.asset.browser_download_url;
    if (!picked || !downloadUrl) continue;
    const apk = picked.asset;
    const version = picked.version || tagVersion;
    if (!version) continue;
    const isPre = Boolean(json.prerelease) || isPrereleaseVersion(version) || isPrereleaseVersion(tagVersion);
    if (!isReleaseEligibleForChannel(version, channel, isPre)) continue;
    const candidate: MobileReleaseCandidate = {
      version,
      url: downloadUrl,
      fileName: apk.name ?? apkAssetName(version),
      size: apk.size ?? 0,
      sha256: /^sha256:([0-9a-f]{64})$/i.exec(apk.digest ?? "")?.[1]?.toLowerCase(),
      page: json.html_url ?? RELEASES_PAGE,
      notes: shortReleaseNotes(json.body),
      prerelease: isPre,
      channel,
    };
    if (!best || compareVersions(candidate.version, best.version) > 0) {
      best = candidate;
    }
  }
  return best;
}

export const TESTFLIGHT_APP_URL = "itms-beta://";
export const TESTFLIGHT_STORE_FALLBACK_URL = "https://apps.apple.com/app/testflight/id899247664";

/**
 * Resolves the true installed SemVer string on mobile, recovering prerelease suffixes (`-beta.N`)
 * that Apple App Store Connect strips from iOS `CFBundleShortVersionString` (ITMS-90060).
 */
export function resolveInstalledMobileVersion(sources: {
  nativeVersion?: string | null;
  expoVersion?: string | null;
  buildNumber?: string | number | null;
}): string {
  const clean = (v: unknown): string => {
    if (typeof v !== "string") return "";
    const trimmed = v.trim();
    return trimmed && trimmed !== "0.0.0" ? trimmed : "";
  };
  const nativeVer = clean(sources.nativeVersion);
  const expoVer = clean(sources.expoVersion);
  if (nativeVer) {
    if (isPrereleaseVersion(nativeVer)) return nativeVer;
    const nativeParsed = parseVersion(nativeVer);
    const expoParsed = parseVersion(expoVer);
    if (
      nativeParsed &&
      expoParsed &&
      isPrereleaseVersion(expoVer) &&
      nativeParsed.major === expoParsed.major &&
      nativeParsed.minor === expoParsed.minor &&
      nativeParsed.patch === expoParsed.patch
    ) {
      return expoVer;
    }
    // When Expo config explicitly declares the exact same non-prerelease major.minor.patch, trust it
    // (Apple ITMS-90060 only strips CFBundleShortVersionString, never expoConfig.version).
    if (
      nativeParsed &&
      expoParsed &&
      !isPrereleaseVersion(expoVer) &&
      nativeParsed.major === expoParsed.major &&
      nativeParsed.minor === expoParsed.minor &&
      nativeParsed.patch === expoParsed.patch
    ) {
      return nativeVer;
    }
    // Fallback when expoConfig is unavailable: decode monotonic prerelease slot (1..98) encoded in buildNumber.
    if (nativeParsed && sources.buildNumber !== undefined && sources.buildNumber !== null) {
      const head = String(sources.buildNumber).trim().split(".")[0] ?? "";
      const code = /^\d+$/.test(head) ? Number.parseInt(head, 10) : NaN;
      if (Number.isSafeInteger(code) && code > 0) {
        const major = Math.floor(code / 100_000_000);
        const minor = Math.floor((code % 100_000_000) / 100_000);
        const patch = Math.floor((code % 100_000) / 100);
        const slot = code % 100;
        if (
          major === nativeParsed.major &&
          minor === nativeParsed.minor &&
          patch === nativeParsed.patch &&
          slot >= 1 &&
          slot <= 98
        ) {
          return `${major}.${minor}.${patch}-beta.${slot}`;
        }
      }
    }
    return nativeVer;
  }
  return expoVer || "0.0.0";
}

/** Ordered URLs to open Apple TestFlight directly, falling back to public invite or App Store page. */
export function resolveTestFlightOpenUrls(publicTestFlightUrl?: string | null): string[] {
  const urls: string[] = [TESTFLIGHT_APP_URL];
  const pub = publicTestFlightUrl?.trim() ?? "";
  if (/^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9_-]+/i.test(pub)) {
    urls.push(pub);
  }
  urls.push(TESTFLIGHT_STORE_FALLBACK_URL);
  return urls;
}

/** Resolves the iOS release entry from a parsed `RELEASE-MANIFEST.json`, enforcing channel eligibility. */
export function manifestToIosRelease(
  manifest: ReturnType<typeof parseReleaseManifest>,
  channel: UpdateChannel,
  notes = "",
): MobileReleaseCandidate | null {
  if (!manifest) return null;
  const entry = resolveChannelFromManifest(manifest, "ios-arm64");
  const version = entry?.version ?? manifest.releaseVersion;
  if (!version || !isReleaseEligibleForChannel(version, channel)) return null;
  const tag = entry?.tag ?? `v${version}`;
  const fileName = entry ? resolvePreferredAssetFileName(entry) : releaseAssetNameForChannel(version, "ios-arm64");
  return {
    version,
    url: TESTFLIGHT_APP_URL,
    fileName,
    size: entry?.size ?? 0,
    sha256: entry?.sha256,
    page: `https://github.com/${RELEASE_REPO}/releases/tag/${tag}`,
    notes,
    prerelease: isPrereleaseVersion(version),
    channel,
  };
}

/** Selects the highest-SemVer eligible iOS release from a GitHub Releases API listing. */
export function selectIosReleaseFromGithubList(
  list: readonly GithubReleaseListItem[],
  channel: UpdateChannel,
): MobileReleaseCandidate | null {
  let best: MobileReleaseCandidate | null = null;
  for (const json of list) {
    if (!json || json.draft) continue;
    const tagParsed = parseVersion(json.tag_name ?? "");
    const tagVersion = tagParsed?.raw ?? "";
    const assets = json.assets ?? [];
    const picked =
      (tagVersion ? pickPreferredChannelAsset(assets, "ios-arm64", tagVersion) : null) ??
      pickPreferredChannelAsset(assets, "ios-arm64");
    const ipa = picked?.asset;
    const version = picked?.version || tagVersion;
    if (!version) continue;
    const isPre = Boolean(json.prerelease) || isPrereleaseVersion(version) || isPrereleaseVersion(tagVersion);
    if (!isReleaseEligibleForChannel(version, channel, isPre)) continue;
    const candidate: MobileReleaseCandidate = {
      version,
      url: TESTFLIGHT_APP_URL,
      fileName: picked?.fileName ?? releaseAssetNameForChannel(version, "ios-arm64"),
      size: ipa?.size ?? 0,
      sha256: /^sha256:([0-9a-f]{64})$/i.exec(ipa?.digest ?? "")?.[1]?.toLowerCase(),
      page: json.html_url ?? RELEASES_PAGE,
      notes: shortReleaseNotes(json.body),
      prerelease: isPre,
      channel,
    };
    if (!best || compareVersions(candidate.version, best.version) > 0) {
      best = candidate;
    }
  }
  return best;
}

/** Max length accepted for native app build identifiers sent in `hello.appBuild`. */
export const MAX_APP_BUILD_LENGTH = 32;

/**
 * Pure resolver for the native app build identifier (iOS `CFBundleVersion` / Android `versionCode`).
 * Gracefully returns `undefined` in web or Node unit-test runtimes when no build metadata exists.
 */
export function resolveAppBuild(sources: {
  nativeBuild?: string | number | null;
  expoNativeBuild?: string | number | null;
  iosBuildNumber?: string | number | null;
  androidVersionCode?: string | number | null;
  platformOs?: string;
}): string | undefined {
  const os = (sources.platformOs ?? "").trim().toLowerCase();
  const candidates: Array<string | number | null | undefined> = [];
  if (os === "ios") {
    candidates.push(sources.nativeBuild, sources.expoNativeBuild, sources.iosBuildNumber);
  } else if (os === "android") {
    candidates.push(sources.nativeBuild, sources.expoNativeBuild, sources.androidVersionCode);
  } else if (!os) {
    candidates.push(sources.nativeBuild, sources.expoNativeBuild);
  } else {
    // Web and other non-mobile runtimes must never leak app.json ios.buildNumber or android.versionCode.
    candidates.push(sources.nativeBuild);
  }
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return String(Math.trunc(raw)).slice(0, MAX_APP_BUILD_LENGTH);
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) return trimmed.slice(0, MAX_APP_BUILD_LENGTH);
    }
  }
  return undefined;
}
