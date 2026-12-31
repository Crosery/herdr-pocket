// Dual-read helpers for Atmamis / legacy Herdr Pocket release assets, services, and environment variables.

import { homedir } from "node:os";
import { join } from "node:path";
import {
  alternateReleaseUrl,
  bundleAssetName,
  channelFromAssetName,
  legacyBundleAssetName,
  releaseRepoCandidates,
} from "@herdr-pocket/protocol";

export interface BundleAssetMatch {
  name: string;
  url: string;
}

/**
 * Matches a release bundle asset in `assets`, preferring canonical `atmamis-<version>.tar.gz`,
 * then any adaptive `<brand-slug>-<version>.tar.gz`, and finally legacy `herdr-pocket-<version>.tar.gz`.
 */
export function resolveBundleAsset(
  assets: Record<string, string>,
  version: string,
): BundleAssetMatch | undefined {
  const cleanVer = version.trim().replace(/^v/i, "");
  const canonical = bundleAssetName(cleanVer);
  if (assets[canonical]) return { name: canonical, url: assets[canonical]! };
  const legacy = legacyBundleAssetName(cleanVer);
  for (const [name, url] of Object.entries(assets)) {
    if (!url || name === legacy) continue;
    const info = channelFromAssetName(name);
    if (info && info.channel === "bundle" && info.version === cleanVer) {
      return { name, url };
    }
  }
  if (assets[legacy]) return { name: legacy, url: assets[legacy]! };
  return undefined;
}

export interface ServiceCandidate {
  name: string;
  file: string;
  commands: string[][];
}

export const SERVICE_NAMES = {
  hostLaunchd: "com.atmamis.hostd",
  legacyHostLaunchd: "com.herdr-pocket.hostd",
  hostSystemd: "atmamis-hostd.service",
  legacyHostSystemd: "herdr-pocket-hostd.service",
  relaySystemd: "atmamis-relay.service",
  legacyRelaySystemd: "herdr-pocket-relay.service",
  hostWindows: "Atmamis",
  legacyHostWindows: "HerdrPocket",
} as const;

/** Builds ordered service restart candidates (canonical Atmamis name first, legacy fallback second). */
export function serviceRestartCandidates(
  service: "host" | "relay",
  root: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
  uid = process.getuid?.() ?? 501,
): ServiceCandidate[] {
  if (service === "relay") {
    return [SERVICE_NAMES.relaySystemd, SERVICE_NAMES.legacyRelaySystemd].map((name) => ({
      name,
      file: `/etc/systemd/system/${name}`,
      commands: [["systemctl", "restart", name]],
    }));
  }
  if (platform === "darwin") {
    const domain = `gui/${uid}`;
    return [SERVICE_NAMES.hostLaunchd, SERVICE_NAMES.legacyHostLaunchd].map((name) => {
      const file = join(home, "Library", "LaunchAgents", `${name}.plist`);
      return {
        name,
        file,
        commands: [
          ["launchctl", "kickstart", "-k", `${domain}/${name}`],
          ["launchctl", "bootstrap", domain, file],
        ],
      };
    });
  }
  if (platform === "win32") {
    return [
      {
        name: SERVICE_NAMES.hostWindows,
        file: join(root, "bin", "hostd-start.js"),
        commands: [[process.execPath, "--no-warnings", join(root, "current", "apps", "hostd", "src", "cli.ts"), "service", "restart"]],
      },
    ];
  }
  const systemdDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  return [SERVICE_NAMES.hostSystemd, SERVICE_NAMES.legacyHostSystemd].map((name) => ({
    name,
    file: join(systemdDir, name),
    commands: [["systemctl", "--user", "restart", name]],
  }));
}

/** Expands mirror-ordered URLs to include the transition repo alias (`atmamis/atmamis` <-> `Crosery/herdr-pocket`). */
export function expandMirrorUrlsWithRepoFallback(
  expand: (githubUrl: string) => string[],
  url: string,
): string[] {
  const primary = expand(url);
  const alt = alternateReleaseUrl(url);
  if (!alt) return primary;
  return Array.from(new Set([...primary, ...expand(alt)]));
}

/** Runs `load(url)` and retries `alternateReleaseUrl(url)` when the primary repo URL fails during transition. */
export async function withAlternateReleaseUrl<T>(
  url: string,
  load: (candidateUrl: string) => Promise<T>,
): Promise<T> {
  try {
    return await load(url);
  } catch (err) {
    const alt = alternateReleaseUrl(url);
    if (!alt) throw err;
    return await load(alt);
  }
}

/** Fetches a GitHub Releases API path across `[primaryRepo, legacyFallbackRepo]` on HTTP 404/410. */
export async function fetchRepoApiWithFallback(
  apiBase: string,
  primaryRepo: string,
  pathSuffix: string,
  headers: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{ res: Response; url: string; repo: string }> {
  const candidates = releaseRepoCandidates(primaryRepo);
  let last: { res: Response; url: string; repo: string } | undefined;
  for (const r of candidates) {
    const url = `${apiBase}/repos/${r}/${pathSuffix}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) }).catch((e: Error) => {
      const cause = (e.cause as Error | undefined)?.message ?? e.message;
      throw new Error(`could not reach ${apiBase} (${cause})`);
    });
    last = { res, url, repo: r };
    if (res.status !== 404 && res.status !== 410) return last;
  }
  return last!;
}
