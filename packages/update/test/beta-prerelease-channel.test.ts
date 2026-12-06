import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  compareVersions,
  defaultClientConfig,
  effectiveUpdateChannel,
  isNewerVersion,
  isPrereleaseVersion,
  isReleaseEligibleForChannel,
  normalizeUpdateChannel,
  parseClientConfig,
  parseVersion,
  shouldAutoPromptUpdate,
  updateChannelFromEnv,
} from "@herdr-pocket/protocol";
import {
  checkForUpdate,
  currentUpdateChannel,
  isValidReleaseVersion,
  latestRelease,
  setClientConfigValue,
} from "../src/index.ts";
import { planCarriedReleaseAssets } from "../../../scripts/sync-carried-release-assets.mjs";
import { compareSemver, parseSemver } from "../../../scripts/prepare-release.mjs";

const VERSION_STABLE_OLD = "0.3.11";
const VERSION_BETA_ONE = "0.3.12-beta.1";
const VERSION_BETA_TWO = "0.3.12-beta.2";
const VERSION_BETA_TEN = "0.3.12-beta.10";
const VERSION_STABLE_NEW = "0.3.12";
const VERSION_ALPHA_ONE = "0.3.12-alpha.1";
const VERSION_RC_ONE = "0.3.12-rc.1";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("strict SemVer 2.0.0 pre-release ordering & validation across protocol, update, and prepare-release", () => {
  const ordered = [
    VERSION_STABLE_OLD,
    VERSION_ALPHA_ONE,
    VERSION_BETA_ONE,
    VERSION_BETA_TWO,
    VERSION_BETA_TEN,
    VERSION_RC_ONE,
    VERSION_STABLE_NEW,
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const lo = ordered[i]!;
      const hi = ordered[j]!;
      assert.ok(compareVersions(lo, hi) < 0, `expected ${lo} < ${hi}`);
      assert.ok(compareVersions(hi, lo) > 0, `expected ${hi} > ${lo}`);
      assert.equal(isNewerVersion(hi, lo), true, `expected isNewerVersion(${hi}, ${lo}) === true`);
      assert.equal(isNewerVersion(lo, hi), false, `expected isNewerVersion(${lo}, ${hi}) === false`);
      // Verify prepare-release.mjs matches identical SemVer ordering (never lexicographic beta.10 < beta.2)
      assert.ok(compareSemver(parseSemver(lo)!, parseSemver(hi)!) < 0, `prepare-release expected ${lo} < ${hi}`);
    }
    assert.equal(compareVersions(ordered[i]!, ordered[i]!), 0);
  }

  // SemVer 2.0.0 §11.4 edge cases: numeric < non-numeric, shorter < longer, build metadata ignored
  assert.ok(compareVersions("0.3.12-1", "0.3.12-alpha") < 0);
  assert.ok(compareVersions("0.3.12-beta", "0.3.12-beta.1") < 0);
  assert.equal(compareVersions("0.3.12-beta.1+build.1", "0.3.12-beta.1+build.99"), 0);

  // Prerelease detection
  assert.equal(isPrereleaseVersion(VERSION_STABLE_OLD), false);
  assert.equal(isPrereleaseVersion(VERSION_STABLE_NEW), false);
  assert.equal(isPrereleaseVersion(VERSION_BETA_ONE), true);
  assert.equal(isPrereleaseVersion(`v${VERSION_BETA_TEN}`), true);
  assert.equal(isPrereleaseVersion(VERSION_ALPHA_ONE), true);
  assert.equal(isPrereleaseVersion(VERSION_RC_ONE), true);

  // Invalid tags and traversal strings strictly rejected
  for (const invalid of [
    "",
    "not-a-version",
    "0.3.12-",
    "0.3.12-beta..1",
    "0.3.12-.beta",
    "0.3.12-beta.",
    "../0.3.12",
    "0.3.12/evil",
    "0.3.12\0",
  ]) {
    assert.equal(parseVersion(invalid), null, `parseVersion must reject ${JSON.stringify(invalid)}`);
    assert.equal(isValidReleaseVersion(invalid), false, `isValidReleaseVersion must reject ${JSON.stringify(invalid)}`);
    assert.equal(isPrereleaseVersion(invalid), false);
    assert.equal(isNewerVersion(invalid, VERSION_STABLE_OLD), false);
  }
});

test("channel policy & auto-prompt gate enforce zero beta popups on stable channel", () => {
  assert.equal(defaultClientConfig().update.channel, "stable");
  assert.equal(normalizeUpdateChannel(undefined), "stable");
  assert.equal(normalizeUpdateChannel("BETA"), "beta");
  assert.equal(normalizeUpdateChannel("invalid"), "stable");
  assert.equal(updateChannelFromEnv("beta"), "beta");
  assert.equal(updateChannelFromEnv("stable"), "stable");
  assert.equal(updateChannelFromEnv(""), undefined);

  // Config schema validates update.channel cleanly
  const validBeta = parseClientConfig({ version: 1, update: { channel: "beta" } });
  assert.deepEqual(validBeta.problems, []);
  assert.equal(validBeta.config.update.channel, "beta");

  const badChannel = parseClientConfig({ version: 1, update: { channel: "nightly" } });
  assert.ok(badChannel.problems.length > 0);
  assert.equal(badChannel.config.update.channel, "stable");

  // Effective channel
  assert.equal(effectiveUpdateChannel("stable", VERSION_STABLE_OLD), "stable");
  assert.equal(effectiveUpdateChannel("beta", VERSION_STABLE_OLD), "beta");
  assert.equal(effectiveUpdateChannel("stable", VERSION_BETA_ONE), "beta");

  // Critical invariant: stable channel NEVER prompts for beta even when 0.3.12-beta.1 > 0.3.11
  assert.equal(isReleaseEligibleForChannel(VERSION_BETA_ONE, "stable"), false);
  assert.equal(isReleaseEligibleForChannel(VERSION_STABLE_NEW, "stable", true), false);
  assert.equal(
    shouldAutoPromptUpdate({
      candidateVersion: VERSION_BETA_ONE,
      currentVersion: VERSION_STABLE_OLD,
      channel: "stable",
    }),
    false,
  );
  // Stable channel DOES prompt for stable 0.3.12
  assert.equal(
    shouldAutoPromptUpdate({
      candidateVersion: VERSION_STABLE_NEW,
      currentVersion: VERSION_STABLE_OLD,
      channel: "stable",
    }),
    true,
  );
  // Beta channel prompts for beta.1 -> beta.10 -> 0.3.12
  assert.equal(
    shouldAutoPromptUpdate({
      candidateVersion: VERSION_BETA_ONE,
      currentVersion: VERSION_STABLE_OLD,
      channel: "beta",
    }),
    true,
  );
  assert.equal(
    shouldAutoPromptUpdate({
      candidateVersion: VERSION_BETA_TEN,
      currentVersion: VERSION_BETA_TWO,
      channel: "beta",
    }),
    true,
  );
  assert.equal(
    shouldAutoPromptUpdate({
      candidateVersion: VERSION_STABLE_NEW,
      currentVersion: VERSION_BETA_TEN,
      channel: "beta",
    }),
    true,
  );
});

test("packages/update latestRelease & checkForUpdate isolate stable vs beta channels and support explicit beta --version", async () => {
  let releasesList = [
    { tag_name: `v${VERSION_BETA_TWO}`, draft: false, prerelease: true, assets: [] },
    { tag_name: `v${VERSION_BETA_TEN}`, draft: false, prerelease: true, assets: [] },
    { tag_name: `v${VERSION_BETA_ONE}`, draft: false, prerelease: true, assets: [] },
    { tag_name: `v${VERSION_STABLE_OLD}`, draft: false, prerelease: false, assets: [] },
    { tag_name: "v9.9.9-beta.1", draft: true, prerelease: true, assets: [] },
  ];
  let latestStable = { tag_name: `v${VERSION_STABLE_OLD}`, draft: false, prerelease: false, assets: [] };

  const server = createServer((req, res) => {
    const u = req.url ?? "";
    if (u === "/repos/acme/pocket/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(latestStable));
      return;
    }
    if (u.startsWith("/repos/acme/pocket/releases?per_page=")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(releasesList));
      return;
    }
    const tagMatch = /^\/repos\/acme\/pocket\/releases\/tags\/([^?]+)$/.exec(u);
    if (tagMatch) {
      const wanted = decodeURIComponent(tagMatch[1]!);
      const hit = releasesList.find((r) => r.tag_name === wanted && !r.draft);
      if (hit) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(hit));
        return;
      }
    }
    res.writeHead(404).end();
  });

  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
  );
  const homeDir = makeTempDir("hp-beta-cfg-");
  const prevEnv = {
    HERDR_POCKET_API: process.env.HERDR_POCKET_API,
    HERDR_POCKET_REPO: process.env.HERDR_POCKET_REPO,
    HERDR_POCKET_HOME: process.env.HERDR_POCKET_HOME,
    HERDR_POCKET_UPDATE_CHANNEL: process.env.HERDR_POCKET_UPDATE_CHANNEL,
  };
  process.env.HERDR_POCKET_API = `http://127.0.0.1:${port}`;
  process.env.HERDR_POCKET_REPO = "acme/pocket";
  process.env.HERDR_POCKET_HOME = homeDir;
  delete process.env.HERDR_POCKET_UPDATE_CHANNEL;

  try {
    // Default stable channel ignores v0.3.12-beta.10 and reports up-to-date on 0.3.11
    assert.equal(currentUpdateChannel(undefined, VERSION_STABLE_OLD), "stable");
    const stableCheck = await checkForUpdate(VERSION_STABLE_OLD, { channel: "stable" });
    assert.equal(stableCheck.latest.version, VERSION_STABLE_OLD);
    assert.equal(stableCheck.newer, false);

    // Beta channel discovers v0.3.12-beta.10 (NOT lexicographic beta.2, NOT draft 9.9.9-beta.1)
    const betaCheck = await checkForUpdate(VERSION_STABLE_OLD, { channel: "beta" });
    assert.equal(betaCheck.latest.version, VERSION_BETA_TEN);
    assert.equal(betaCheck.latest.prerelease, true);
    assert.equal(betaCheck.newer, true);

    // Explicit --version v0.3.12-beta.1 resolves exact beta tag cleanly
    const exactBeta = await latestRelease({ version: `v${VERSION_BETA_ONE}` });
    assert.equal(exactBeta.version, VERSION_BETA_ONE);
    assert.equal(exactBeta.tag, `v${VERSION_BETA_ONE}`);
    assert.equal(exactBeta.prerelease, true);

    // Configured update.channel = "beta" in config.json activates beta channel automatically
    setClientConfigValue("update.channel", "beta", join(homeDir, "config.json"));
    assert.equal(currentUpdateChannel(undefined, VERSION_STABLE_OLD), "beta");

    // Once stable v0.3.12 ships, BOTH stable and beta channels resolve v0.3.12 cleanly!
    latestStable = { tag_name: `v${VERSION_STABLE_NEW}`, draft: false, prerelease: false, assets: [] };
    releasesList = [latestStable, ...releasesList];

    const betaToStable = await checkForUpdate(VERSION_BETA_TEN, { channel: "beta" });
    assert.equal(betaToStable.latest.version, VERSION_STABLE_NEW);
    assert.equal(betaToStable.latest.prerelease, false);
    assert.equal(betaToStable.newer, true);

    const stableUpgrade = await checkForUpdate(VERSION_STABLE_OLD, { channel: "stable" });
    assert.equal(stableUpgrade.latest.version, VERSION_STABLE_NEW);
    assert.equal(stableUpgrade.newer, true);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CI carry-forward script never carries beta prerelease artifacts into a stable release", () => {
  const betaPrevManifest = {
    schema: 1,
    releaseVersion: VERSION_BETA_ONE,
    channels: {
      "android-arm64": {
        version: VERSION_BETA_ONE,
        tag: `v${VERSION_BETA_ONE}`,
        fileName: `herdr-pocket-${VERSION_BETA_ONE}-android-arm64.apk`,
        sha256: "a".repeat(64),
      },
      "macos-arm64": {
        version: VERSION_STABLE_OLD,
        tag: `v${VERSION_STABLE_OLD}`,
        fileName: `herdr-pocket-${VERSION_STABLE_OLD}-macos-arm64.dmg`,
        sha256: "b".repeat(64),
      },
    },
  };

  const recentReleases = [
    {
      tag_name: `v${VERSION_BETA_ONE}`,
      draft: false,
      prerelease: true,
      assets: [{ name: `herdr-pocket-${VERSION_BETA_ONE}-android-arm64.apk` }],
    },
    {
      tag_name: `v${VERSION_STABLE_OLD}`,
      draft: false,
      prerelease: false,
      assets: [{ name: `herdr-pocket-${VERSION_STABLE_OLD}-android-arm64.apk` }],
    },
  ];

  // Building stable v0.3.12 must NEVER carry forward v0.3.12-beta.1 APK; must fall back to stable v0.3.11
  const stablePlan = planCarriedReleaseAssets({
    distFiles: [`herdr-pocket-${VERSION_STABLE_NEW}-macos-arm64.dmg`],
    prevManifest: betaPrevManifest,
    recentReleases,
    currentTag: `v${VERSION_STABLE_NEW}`,
  });
  const stableAndroid = stablePlan.find((item) => item.channel === "android-arm64");
  assert.equal(stableAndroid?.version, VERSION_STABLE_OLD);

  // Building beta v0.3.12-beta.2 CAN carry forward v0.3.12-beta.1 APK
  const betaPlan = planCarriedReleaseAssets({
    distFiles: [`herdr-pocket-${VERSION_BETA_TWO}-macos-arm64.dmg`],
    prevManifest: betaPrevManifest,
    recentReleases,
    currentTag: `v${VERSION_BETA_TWO}`,
  });
  const betaAndroid = betaPlan.find((item) => item.channel === "android-arm64");
  assert.equal(betaAndroid?.version, VERSION_BETA_ONE);
});
