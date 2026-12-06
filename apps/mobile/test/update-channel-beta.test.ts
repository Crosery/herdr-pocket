import assert from "node:assert/strict";
import test from "node:test";
import type { GithubReleaseListItem, MobileReleaseCandidate } from "../src/lib/updateChannel.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileUpdateChannelBetaHooks";

async function ensureMobileHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureMobileHooks();

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const updateChannelMod = await import("../src/lib/updateChannel.ts");

const VERSION_STABLE_OLD = "0.3.11";
const VERSION_BETA_ONE = "0.3.12-beta.1";
const VERSION_BETA_TWO = "0.3.12-beta.2";
const VERSION_BETA_TEN = "0.3.12-beta.10";
const VERSION_STABLE_NEW = "0.3.12";
const RELAY_SERVER = "https://pocket.example.com";

function makeGithubItem(version: string, opts: { prerelease?: boolean; draft?: boolean } = {}): GithubReleaseListItem {
  return {
    tag_name: `v${version}`,
    draft: opts.draft ?? false,
    prerelease: opts.prerelease ?? version.includes("-"),
    html_url: `https://github.com/Crosery/herdr-pocket/releases/tag/v${version}`,
    body: `# v${version}\n- Change for ${version}`,
    assets: [
      {
        name: `herdr-pocket-${version}-android-arm64.apk`,
        browser_download_url: `https://github.com/Crosery/herdr-pocket/releases/download/v${version}/herdr-pocket-${version}-android-arm64.apk`,
        size: 52_000_000,
        digest: `sha256:${"a".repeat(64)}`,
      },
    ],
  };
}

test("Mobile stable channel NEVER shows auto-prompt or accepts push notifications for Beta prereleases", () => {
  assert.equal(updateChannelMod.activeMobileUpdateChannel("stable", VERSION_STABLE_OLD), "stable");
  assert.equal(updateChannelMod.activeMobileUpdateChannel(undefined, VERSION_STABLE_OLD), "stable");
  assert.equal(updateChannelMod.activeMobileUpdateChannel("beta", VERSION_STABLE_OLD), "beta");
  assert.equal(updateChannelMod.activeMobileUpdateChannel("stable", VERSION_BETA_ONE), "beta");

  const betaCandidate: MobileReleaseCandidate = {
    version: VERSION_BETA_ONE,
    url: `https://github.com/Crosery/herdr-pocket/releases/download/v${VERSION_BETA_ONE}/herdr-pocket-${VERSION_BETA_ONE}-android-arm64.apk`,
    fileName: `herdr-pocket-${VERSION_BETA_ONE}-android-arm64.apk`,
    size: 52_000_000,
    page: `https://github.com/Crosery/herdr-pocket/releases/tag/v${VERSION_BETA_ONE}`,
    notes: "Beta notes",
    prerelease: true,
    channel: "beta",
  };
  const stableCandidate: MobileReleaseCandidate = {
    version: VERSION_STABLE_NEW,
    url: `https://github.com/Crosery/herdr-pocket/releases/download/v${VERSION_STABLE_NEW}/herdr-pocket-${VERSION_STABLE_NEW}-android-arm64.apk`,
    fileName: `herdr-pocket-${VERSION_STABLE_NEW}-android-arm64.apk`,
    size: 52_000_000,
    page: `https://github.com/Crosery/herdr-pocket/releases/tag/v${VERSION_STABLE_NEW}`,
    notes: "Official release",
    prerelease: false,
    channel: "stable",
  };

  // Critical invariant: stable channel NEVER shows auto-prompt for Beta prerelease
  assert.equal(
    updateChannelMod.shouldShowMobileAutoPrompt({
      release: betaCandidate,
      phase: "available",
      promptedVersion: null,
      channel: "stable",
      currentVersion: VERSION_STABLE_OLD,
    }),
    false,
  );
  // Stable channel DOES show auto-prompt for official stable release
  assert.equal(
    updateChannelMod.shouldShowMobileAutoPrompt({
      release: stableCandidate,
      phase: "available",
      promptedVersion: null,
      channel: "stable",
      currentVersion: VERSION_STABLE_OLD,
    }),
    true,
  );
  // Already prompted once -> stays quiet
  assert.equal(
    updateChannelMod.shouldShowMobileAutoPrompt({
      release: stableCandidate,
      phase: "available",
      promptedVersion: VERSION_STABLE_NEW,
      channel: "stable",
      currentVersion: VERSION_STABLE_OLD,
    }),
    false,
  );

  // Push notification gate rejects beta on stable channel, accepts on beta channel
  assert.equal(
    updateChannelMod.shouldAcceptMobilePushNotification({
      version: VERSION_BETA_ONE,
      currentVersion: VERSION_STABLE_OLD,
      channel: "stable",
    }),
    false,
  );
  assert.equal(
    updateChannelMod.shouldAcceptMobilePushNotification({
      version: VERSION_STABLE_NEW,
      currentVersion: VERSION_STABLE_OLD,
      channel: "stable",
    }),
    true,
  );
  assert.equal(
    updateChannelMod.shouldAcceptMobilePushNotification({
      version: VERSION_BETA_ONE,
      currentVersion: VERSION_STABLE_OLD,
      channel: "beta",
    }),
    true,
  );
});

test("Mobile GitHub API & manifest resolution enforce strict SemVer ordering for stable vs beta channels", () => {
  const listWithBetas = [
    makeGithubItem(VERSION_BETA_TWO),
    makeGithubItem(VERSION_BETA_TEN),
    makeGithubItem(VERSION_BETA_ONE),
    makeGithubItem(VERSION_STABLE_OLD),
    makeGithubItem("9.9.9-beta.1", { draft: true, prerelease: true }),
  ];

  // Stable channel skips all betas and picks 0.3.11
  const stablePick = updateChannelMod.selectAndroidReleaseFromGithubList(listWithBetas, "stable");
  assert.equal(stablePick?.version, VERSION_STABLE_OLD);
  assert.equal(stablePick?.prerelease, false);

  // Beta channel picks 0.3.12-beta.10 (NOT lexicographic beta.2, NOT draft)
  const betaPick = updateChannelMod.selectAndroidReleaseFromGithubList(listWithBetas, "beta");
  assert.equal(betaPick?.version, VERSION_BETA_TEN);
  assert.equal(betaPick?.prerelease, true);

  // Once stable 0.3.12 ships, beta channel upgrades cleanly to 0.3.12
  const listWithStable = [makeGithubItem(VERSION_STABLE_NEW), ...listWithBetas];
  const betaToStable = updateChannelMod.selectAndroidReleaseFromGithubList(listWithStable, "beta");
  assert.equal(betaToStable?.version, VERSION_STABLE_NEW);
  assert.equal(betaToStable?.prerelease, false);

  // Manifest helper enforces channel eligibility
  const betaManifest = protocol.buildReleaseManifest({
    releaseVersion: VERSION_BETA_ONE,
    sums: { [`herdr-pocket-${VERSION_BETA_ONE}-android-arm64.apk`]: "b".repeat(64) },
  });
  assert.equal(updateChannelMod.manifestToAndroidRelease(betaManifest, "stable"), null);
  const resolvedBeta = updateChannelMod.manifestToAndroidRelease(betaManifest, "beta", "Beta changelog");
  assert.equal(resolvedBeta?.version, VERSION_BETA_ONE);
  assert.equal(resolvedBeta?.prerelease, true);

  // Relay URL construction
  assert.equal(updateChannelMod.buildRelayLatestUrl(`${RELAY_SERVER}/`, "stable"), `${RELAY_SERVER}/v1/releases/latest`);
  assert.equal(
    updateChannelMod.buildRelayLatestUrl(`${RELAY_SERVER}/`, "beta"),
    `${RELAY_SERVER}/v1/releases/latest?channel=beta`,
  );
});
