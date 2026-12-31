import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALLOWED_RELEASE_REPOS,
  ASSET_LEGACY_PREFIX,
  ASSET_PREFIX,
  CLIENT_CONFIG_KEYS,
  LEGACY_RELEASE_REPO,
  PRODUCT_DISPLAY_NAME,
  PRODUCT_LEGACY_NAME,
  PRODUCT_LEGACY_SLUG,
  PRODUCT_SLUG,
  RELEASE_REPO,
  alternateReleaseUrl,
  apkAssetName,
  brandEnv,
  brandEnvAliases,
  brandEnvEntry,
  buildReleaseManifest,
  bundleAssetName,
  channelFromAssetName,
  configKeySpec,
  isAllowedReleaseRepo,
  isAllowedReleaseUrl,
  isAtmamisAssetPrefix,
  legacyApkAssetName,
  legacyBundleAssetName,
  parseBrandChannelAsset,
  parseReleaseManifest,
  pickPreferredChannelAsset,
  pickPreferredChannelAssetFromSums,
  releaseAssetCandidatesForChannel,
  releaseAssetNameForChannel,
  releaseFromSums,
  releaseRepoCandidates,
  resolvePreferredAssetFileName,
  type ReleaseChannelId,
} from "../src/index.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("b32 Atmamis brand constants & dual-read env helpers", () => {
  test("exports canonical Atmamis constants and atmamis/atmamis RELEASE_REPO with legacy Crosery/herdr-pocket dual-compat", () => {
    assert.equal(PRODUCT_DISPLAY_NAME, "Atmamis");
    assert.equal(PRODUCT_LEGACY_NAME, "Herdr Pocket");
    assert.equal(PRODUCT_SLUG, "atmamis");
    assert.equal(PRODUCT_LEGACY_SLUG, "herdr-pocket");
    assert.equal(ASSET_PREFIX, "atmamis");
    assert.equal(ASSET_LEGACY_PREFIX, "herdr-pocket");
    assert.equal(RELEASE_REPO, "atmamis/atmamis");
    assert.equal(LEGACY_RELEASE_REPO, "Crosery/herdr-pocket");
    assert.deepEqual([...ALLOWED_RELEASE_REPOS], ["atmamis/atmamis", "Crosery/herdr-pocket", "Crosery/atmamis"]);
    assert.equal(isAllowedReleaseRepo("atmamis/atmamis"), true);
    assert.equal(isAllowedReleaseRepo("atmamis/Atmamis"), true);
    assert.equal(isAllowedReleaseRepo("Crosery/atmamis"), true);
    assert.equal(isAllowedReleaseRepo("Crosery/herdr-pocket"), true);
    assert.equal(isAllowedReleaseRepo("Crosery/herdr-pocket-themes"), false);
    assert.equal(isAllowedReleaseRepo("evil/atmamis"), false);
    assert.deepEqual(releaseRepoCandidates("atmamis/atmamis"), ["atmamis/atmamis", "Crosery/herdr-pocket"]);
    assert.deepEqual(releaseRepoCandidates("Crosery/herdr-pocket"), ["Crosery/herdr-pocket", "atmamis/atmamis"]);
    assert.deepEqual(releaseRepoCandidates("custom/fork"), ["custom/fork"]);
    assert.equal(
      alternateReleaseUrl("https://github.com/atmamis/atmamis/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.32.tar.gz"),
      "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.32.tar.gz",
    );
    assert.equal(
      alternateReleaseUrl("https://ghfast.top/https://github.com/Crosery/herdr-pocket/releases/latest/download/SHA256SUMS"),
      "https://ghfast.top/https://github.com/atmamis/atmamis/releases/latest/download/SHA256SUMS",
    );
    assert.equal(
      alternateReleaseUrl("https://api.github.com/repos/atmamis/atmamis/releases?per_page=15"),
      "https://api.github.com/repos/Crosery/herdr-pocket/releases?per_page=15",
    );
    assert.equal(alternateReleaseUrl("https://github.com/Crosery/herdr-pocket-themes/raw/main/a.json"), null);
    assert.equal(isAllowedReleaseUrl("https://github.com/atmamis/atmamis/releases/download/v0.3.46/atmamis-0.3.46.tar.gz"), true);
    assert.equal(isAllowedReleaseUrl("https://ghfast.top/https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46/herdr-pocket-0.3.46.tar.gz"), true);
    assert.equal(isAllowedReleaseUrl("https://api.github.com/repos/atmamis/atmamis/releases?per_page=15"), true);
    assert.equal(isAllowedReleaseUrl("https://github.com/atmamis/atmamis-evil/releases/download/v0.3.46/atmamis-0.3.46.tar.gz"), false);
    assert.equal(isAllowedReleaseUrl("https://github.com/atmamis/atmamis/releases/download/v0.3.46/../evil.dmg"), false);
    assert.equal(isAllowedReleaseUrl("https://github.com/atmamis/atmamis/releases/download/v1.0.0/.%2e/evil.dmg"), false);
    assert.equal(isAllowedReleaseUrl("https://github.com/atmamis/atmamis/releases/download/v1.0.0/%2e./evil.dmg"), false);
    assert.equal(
      isAllowedReleaseUrl("https://mirror.example/https://evil.com/https://github.com/atmamis/atmamis/releases/latest/download/SHA256SUMS"),
      false,
    );
    assert.equal(
      isAllowedReleaseUrl("https://pocket.example.com/mirror/https://github.com/atmamis/atmamis/releases/latest/download/SHA256SUMS"),
      true,
    );
    assert.equal(isAllowedReleaseUrl("https://evil.example/not-prefix-https://github.com/atmamis/atmamis/releases/latest/download/SHA256SUMS"), false);
    assert.equal(apkAssetName("v0.4.0"), "atmamis-0.4.0-android-arm64.apk");
    assert.equal(legacyApkAssetName("v0.4.0"), "herdr-pocket-0.4.0-android-arm64.apk");
    assert.equal(bundleAssetName("v0.4.0"), "atmamis-0.4.0.tar.gz");
    assert.equal(legacyBundleAssetName("v0.4.0"), "herdr-pocket-0.4.0.tar.gz");
    assert.equal(isAtmamisAssetPrefix("atmamis-0.4.0.tar.gz"), true);
    assert.equal(isAtmamisAssetPrefix("herdr-pocket-0.4.0.tar.gz"), true);
    assert.equal(isAtmamisAssetPrefix("other-0.4.0.tar.gz"), false);
  });

  test("brandEnv and brandEnvEntry prefer ATMAMIS_* over HERDR_POCKET_* and ignore blanks", () => {
    assert.equal(brandEnv("MIRROR", { ATMAMIS_MIRROR: "1", HERDR_POCKET_MIRROR: "0" }), "1");
    assert.deepEqual(brandEnvEntry("MIRROR", { ATMAMIS_MIRROR: "1", HERDR_POCKET_MIRROR: "0" }), {
      name: "ATMAMIS_MIRROR",
      value: "1",
    });
    assert.deepEqual(brandEnvEntry("MIRROR", { ATMAMIS_MIRROR: "   ", HERDR_POCKET_MIRROR: "global" }), {
      name: "HERDR_POCKET_MIRROR",
      value: "global",
    });
    assert.equal(brandEnv("HERDR_POCKET_UPDATE_CHECK", { ATMAMIS_UPDATE_CHECK: "0" }), "0");
    assert.equal(brandEnv("UPDATE_CHECK", { HERDR_POCKET_UPDATE_CHECK: "0" }), "0");
    assert.equal(brandEnv("UPDATE_CHECK", {}), undefined);
    assert.deepEqual(brandEnvAliases("MIRROR"), ["ATMAMIS_MIRROR", "HERDR_POCKET_MIRROR"]);
    assert.deepEqual(brandEnvAliases("HERDR_POCKET_MIRROR"), ["ATMAMIS_MIRROR", "HERDR_POCKET_MIRROR"]);
  });

  test("CLIENT_CONFIG_KEYS declares ATMAMIS_* as primary env and HERDR_POCKET_* as legacyEnv", () => {
    const expected: Record<string, [string, string]> = {
      "update.channel": ["ATMAMIS_UPDATE_CHANNEL", "HERDR_POCKET_UPDATE_CHANNEL"],
      "update.region": ["ATMAMIS_MIRROR", "HERDR_POCKET_MIRROR"],
      "update.autoCheck": ["ATMAMIS_UPDATE_CHECK", "HERDR_POCKET_UPDATE_CHECK"],
      "update.autoInstall": ["ATMAMIS_AUTO_UPGRADE", "HERDR_POCKET_AUTO_UPGRADE"],
    };
    for (const [key, [env, legacyEnv]] of Object.entries(expected)) {
      const spec = configKeySpec(key);
      assert.equal(spec?.env, env, `${key}.env`);
      assert.equal(spec?.legacyEnv, legacyEnv, `${key}.legacyEnv`);
    }
    assert.ok(CLIENT_CONFIG_KEYS.length > 0);
  });
});

describe("b32 dual-read release asset contracts (atmamis-* + legacy herdr-pocket-*)", () => {
  const allChannels: Array<[string, ReleaseChannelId]> = [
    ["-android-arm64.apk", "android-arm64"],
    ["-ios-arm64.ipa", "ios-arm64"],
    ["-harmonyos-arm64.hap", "harmonyos-arm64"],
    ["-macos-arm64.dmg", "macos-arm64"],
    ["-macos-x64.dmg", "macos-x64"],
    ["-windows-x64-setup.exe", "windows-x64-setup"],
    ["-windows-x64.msi", "windows-x64-msi"],
    ["-linux-x64.AppImage", "linux-x64-appimage"],
    ["-linux-x64.deb", "linux-x64-deb"],
    [".tar.gz", "bundle"],
  ];

  test("channelFromAssetName recognizes both atmamis-* and herdr-pocket-* across all 10 channels", () => {
    for (const [suffix, expectedChannel] of allChannels) {
      assert.deepEqual(channelFromAssetName(`atmamis-0.3.46-beta.32${suffix}`), {
        channel: expectedChannel,
        version: "0.3.46-beta.32",
      });
      assert.deepEqual(channelFromAssetName(`herdr-pocket-0.3.46-beta.31${suffix}`), {
        channel: expectedChannel,
        version: "0.3.46-beta.31",
      });
    }
    assert.deepEqual(channelFromAssetName("nova-orbit-0.3.46.tar.gz"), {
      channel: "bundle",
      version: "0.3.46",
    });
    assert.equal(channelFromAssetName("../atmamis-0.3.46.tar.gz"), null);
    assert.equal(channelFromAssetName("UPPER-0.3.46.tar.gz"), null);
    assert.equal(channelFromAssetName("bad_slug-0.3.46.tar.gz"), null);
    assert.equal(channelFromAssetName("atmamis-0.3.46.exe"), null);
  });

  test("parseReleaseManifest accepts mixed atmamis-*, carried-forward herdr-pocket-*, and adaptive slugs while rejecting invalid filenames", () => {
    const raw = JSON.stringify({
      schema: 1,
      releaseVersion: "0.3.46-beta.32",
      updatedAt: "2026-12-31T00:00:00Z",
      channels: {
        bundle: { version: "0.3.46-beta.32", tag: "v0.3.46-beta.32", fileName: "atmamis-0.3.46-beta.32.tar.gz", sha256: SHA_A },
        "android-arm64": { version: "0.3.46-beta.31", tag: "v0.3.46-beta.31", fileName: "herdr-pocket-0.3.46-beta.31-android-arm64.apk", sha256: SHA_B },
        "macos-arm64": { version: "0.3.46-beta.32", tag: "v0.3.46-beta.32", fileName: "BAD_SLUG-0.3.46-beta.32-macos-arm64.dmg", sha256: SHA_A },
        "linux-x64-deb": { version: "0.3.46-beta.32", tag: "v0.3.46-beta.32", fileName: "../atmamis-0.3.46-beta.32-linux-x64.deb", sha256: SHA_A },
      },
    });
    const parsed = parseReleaseManifest(raw);
    assert.ok(parsed);
    assert.equal(parsed.channels.bundle?.fileName, "atmamis-0.3.46-beta.32.tar.gz");
    assert.equal(parsed.channels["android-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.31-android-arm64.apk");
    assert.equal(parsed.channels["macos-arm64"], undefined);
    assert.equal(parsed.channels["linux-x64-deb"], undefined);
  });

  test("buildReleaseManifest prefers atmamis-* over herdr-pocket-* for the same channel and version", () => {
    const manifest = buildReleaseManifest({
      releaseVersion: "0.3.46-beta.32",
      sums: {
        "atmamis-0.3.46-beta.32.tar.gz": SHA_A,
        "herdr-pocket-0.3.46-beta.32.tar.gz": SHA_B,
        "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg": SHA_B,
        "atmamis-0.3.46-beta.32-macos-arm64.dmg": SHA_A,
      },
    });
    assert.equal(manifest.channels.bundle?.fileName, "atmamis-0.3.46-beta.32.tar.gz");
    assert.equal(manifest.channels.bundle?.sha256, SHA_A);
    assert.equal(manifest.channels["macos-arm64"]?.fileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(manifest.channels["macos-arm64"]?.sha256, SHA_A);
  });

  test("releaseFromSums parses atmamis-*, legacy herdr-pocket-*, and mixed listings", () => {
    const newOnly = releaseFromSums(`${SHA_A}  atmamis-0.4.0.tar.gz\n${SHA_B}  atmamis-0.4.0-android-arm64.apk\n`);
    assert.equal(newOnly?.version, "0.4.0");
    assert.equal(newOnly?.sums["atmamis-0.4.0.tar.gz"], SHA_A);

    const legacyOnly = releaseFromSums(`${SHA_B}  herdr-pocket-0.3.45.tar.gz\n`);
    assert.equal(legacyOnly?.version, "0.3.45");
    assert.equal(legacyOnly?.sums["herdr-pocket-0.3.45.tar.gz"], SHA_B);

    const mixed = releaseFromSums(
      `${SHA_B}  herdr-pocket-0.3.45-ios-arm64.ipa\n${SHA_A}  atmamis-0.3.46-beta.32.tar.gz\n`,
    );
    assert.equal(mixed?.version, "0.3.46-beta.32");
  });

  test("SSOT channel helpers pick atmamis-* over herdr-pocket-* and handle carried-forward versions", () => {
    assert.equal(releaseAssetNameForChannel("v0.3.46-beta.32", "macos-arm64"), "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    assert.deepEqual(releaseAssetCandidatesForChannel("0.3.46-beta.32", "windows-x64-setup"), [
      "atmamis-0.3.46-beta.32-windows-x64-setup.exe",
      "herdr-pocket-0.3.46-beta.32-windows-x64-setup.exe",
    ]);
    assert.deepEqual(parseBrandChannelAsset("dist/atmamis-0.3.46-beta.31-android-arm64.apk", "android-arm64"), {
      prefix: "atmamis",
      version: "0.3.46-beta.31",
      fileName: "atmamis-0.3.46-beta.31-android-arm64.apk",
    });

    // Prefer atmamis-* when both exist in release assets
    const pickedBoth = pickPreferredChannelAsset(
      [
        { name: "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg", id: 1 },
        { name: "atmamis-0.3.46-beta.32-macos-arm64.dmg", id: 2 },
      ],
      "macos-arm64",
      "0.3.46-beta.32",
    );
    assert.equal(pickedBoth?.asset.id, 2);
    assert.equal(pickedBoth?.fileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");

    // Fall back to legacy herdr-pocket-* when only legacy exists
    const pickedLegacy = pickPreferredChannelAsset(
      [{ name: "herdr-pocket-0.3.45-linux-x64.AppImage", id: 3 }],
      "linux-x64-appimage",
      "0.3.45",
    );
    assert.equal(pickedLegacy?.asset.id, 3);

    // Carried-forward atmamis-* APK with version different from release tag
    const pickedCarried = pickPreferredChannelAssetFromSums(
      {
        "atmamis-0.3.46-beta.31-android-arm64.apk": SHA_A,
        "atmamis-0.3.46-beta.32.tar.gz": SHA_B,
      },
      "android-arm64",
    );
    assert.equal(pickedCarried?.fileName, "atmamis-0.3.46-beta.31-android-arm64.apk");
    assert.equal(pickedCarried?.version, "0.3.46-beta.31");
  });

  test("parseReleaseManifest preserves wire fileName without in-place mutation while resolvePreferredAssetFileName selects transition atmamisFileName", () => {
    const raw = JSON.stringify({
      schema: 1,
      releaseVersion: "0.3.46-beta.32",
      updatedAt: "2026-12-31T00:00:00Z",
      channels: {
        "macos-arm64": {
          version: "0.3.46-beta.32",
          tag: "v0.3.46-beta.32",
          fileName: "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg",
          atmamisFileName: "atmamis-0.3.46-beta.32-macos-arm64.dmg",
          sha256: SHA_A,
        },
        bundle: {
          version: "0.3.46-beta.32",
          tag: "v0.3.46-beta.32",
          fileName: "herdr-pocket-0.3.46-beta.32.tar.gz",
          atmamisFileName: "../atmamis-evil.tar.gz",
          sha256: SHA_B,
        },
      },
    });
    const parsed = parseReleaseManifest(raw);
    assert.ok(parsed);
    assert.equal(parsed.channels["macos-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(parsed.channels["macos-arm64"]?.atmamisFileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(parsed.channels["macos-arm64"]?.legacyFileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(resolvePreferredAssetFileName(parsed.channels["macos-arm64"]!), "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(
      parsed.channels.bundle?.fileName,
      "herdr-pocket-0.3.46-beta.32.tar.gz",
      "unsafe traversal atmamisFileName must be ignored",
    );
    assert.equal(resolvePreferredAssetFileName(parsed.channels.bundle!), "herdr-pocket-0.3.46-beta.32.tar.gz");
  });
});
