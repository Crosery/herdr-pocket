/**
 * iOS TestFlight launcher & version presentation helpers.
 * Isolated from `lib/update.ts` so Settings views can open TestFlight without adding new named
 * exports to `lib/update.ts` stubs mocked by existing UI tests.
 */
import * as ReactNative from "react-native";
import { RELEASE_REPO, isPrereleaseVersion } from "@herdr-pocket/protocol";
import { resolveTestFlightOpenUrls } from "./updateChannel";

export interface OpenTestFlightResult {
  opened: boolean;
  url: string | null;
}

export interface OpenTestFlightDeps {
  canOpenURL?: (url: string) => Promise<boolean>;
  openURL?: (url: string) => Promise<unknown>;
  publicTestFlightUrl?: string;
  fallbackReleasePage?: string;
}

function defaultPublicTestFlightUrl(): string {
  const raw =
    (typeof process !== "undefined" ? process.env?.EXPO_PUBLIC_IOS_TESTFLIGHT_URL : undefined) ?? "";
  return raw.trim();
}

/**
 * Opens Apple's TestFlight app directly (`itms-beta://`), falling back to an optional public
 * TestFlight invite link, the App Store TestFlight page, or the GitHub Releases page.
 */
export async function openIosTestFlightApp(deps: OpenTestFlightDeps = {}): Promise<OpenTestFlightResult> {
  const linking = (ReactNative as { Linking?: { canOpenURL?: (u: string) => Promise<boolean>; openURL?: (u: string) => Promise<unknown> } }).Linking;
  const canOpenURL = deps.canOpenURL ?? (linking?.canOpenURL ? (u) => linking.canOpenURL!(u) : undefined);
  const openURL = deps.openURL ?? (linking?.openURL ? (u) => linking.openURL!(u) : undefined);
  if (!openURL) return { opened: false, url: null };

  const candidates = resolveTestFlightOpenUrls(deps.publicTestFlightUrl ?? defaultPublicTestFlightUrl());
  const fallbackPage = deps.fallbackReleasePage?.trim() || `https://github.com/${RELEASE_REPO}/releases`;
  const allTargets = [...candidates, fallbackPage];

  for (const url of allTargets) {
    try {
      if (url.startsWith("itms-beta://") && canOpenURL) {
        const supported = await canOpenURL(url).catch(() => false);
        if (!supported) continue;
      }
      await openURL(url);
      return { opened: true, url };
    } catch {
      // Try next fallback URL cleanly.
    }
  }
  return { opened: false, url: null };
}

/** Formats the iOS version & TestFlight build subtitle cleanly (never hides beta tag or build number). */
export function formatIosVersionSummary(version: string, buildNumber?: string): string {
  const cleanVer = version.trim() || "0.0.0";
  const channelLabel = isPrereleaseVersion(cleanVer) ? "Beta 测试版" : "正式版";
  const buildPart = buildNumber?.trim() ? ` (${buildNumber.trim()})` : "";
  return `v${cleanVer}${buildPart}（${channelLabel}）`;
}
