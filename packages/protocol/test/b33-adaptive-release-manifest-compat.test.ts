import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildReleaseManifest,
  channelFromAssetName,
  findFallbackAssetsInSums,
  isValidAdaptiveReleaseAssetName,
  parseAdaptiveReleaseAssetName,
  parseReleaseManifest,
  pickPreferredChannelAsset,
  pickPreferredChannelAssetFromSums,
  releaseAssetBrandAliases,
  releaseFromSums,
  resolveAssetFileNameCandidates,
  resolvePreferredAssetFileName,
  serializeReleaseManifestForWire,
  type ReleaseChannelId,
  type ReleaseManifest,
} from "../src/index.ts";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const SHA_3 = "3".repeat(64);

/**
 * Verbatim frozen parser logic shipped in `v0.3.46-beta.31` (and earlier) desktop & Android clients:
 * strictly drops any channel whose wire `fileName` does not start with `herdr-pocket-`.
 */
function parseReleaseManifestFrozenBeta31(raw: string): {
  schema: 1;
  releaseVersion: string;
  channels: Record<string, { version: string; tag: string; fileName: string; sha256: string }>;
} | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) return null;
  const releaseVersion = typeof obj.releaseVersion === "string" ? obj.releaseVersion.trim().replace(/^v/i, "") : "";
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(releaseVersion)) return null;
  const rawChannels = obj.channels;
  if (!rawChannels || typeof rawChannels !== "object" || Array.isArray(rawChannels)) return null;
  const validIds = new Set([
    "android-arm64",
    "ios-arm64",
    "harmonyos-arm64",
    "macos-arm64",
    "macos-x64",
    "windows-x64-setup",
    "windows-x64-msi",
    "linux-x64-appimage",
    "linux-x64-deb",
    "bundle",
  ]);
  const channels: Record<string, { version: string; tag: string; fileName: string; sha256: string }> = {};
  for (const [key, val] of Object.entries(rawChannels as Record<string, unknown>)) {
    if (!validIds.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const version = typeof item.version === "string" ? item.version.trim().replace(/^v/i, "") : "";
    const fileName = typeof item.fileName === "string" ? item.fileName.trim() : "";
    const sha256 = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    const tag = typeof item.tag === "string" && item.tag.trim() ? item.tag.trim() : `v${version}`;
    if (
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ||
      !/^[0-9a-f]{64}$/i.test(sha256) ||
      !fileName.startsWith("herdr-pocket-") ||
      /[\\/]/.test(fileName)
    ) {
      continue;
    }
    channels[key] = { version, tag, fileName, sha256 };
  }
  return { schema: 1, releaseVersion, channels };
}

const NINE_CHANNELS: ReadonlyArray<readonly [ReleaseChannelId, string]> = [
  ["android-arm64", "-android-arm64.apk"],
  ["ios-arm64", "-ios-arm64.ipa"],
  ["harmonyos-arm64", "-harmonyos-arm64.hap"],
  ["macos-arm64", "-macos-arm64.dmg"],
  ["macos-x64", "-macos-x64.dmg"],
  ["windows-x64-setup", "-windows-x64-setup.exe"],
  ["linux-x64-appimage", "-linux-x64.AppImage"],
  ["linux-x64-deb", "-linux-x64.deb"],
  ["bundle", ".tar.gz"],
];

describe("b33 adaptive release manifest & <= beta.31 wire backward compatibility", () => {
  test("parseReleaseManifest never mutates wire fileName and round-trips through serializeReleaseManifestForWire for frozen <= beta.31 clients", () => {
    const sums: Record<string, string> = {};
    for (const [, suffix] of NINE_CHANNELS) {
      sums[`herdr-pocket-0.3.46-beta.32${suffix}`] = SHA_1;
      sums[`atmamis-0.3.46-beta.32${suffix}`] = SHA_1;
    }
    const built = buildReleaseManifest({
      releaseVersion: "0.3.46-beta.32",
      sums,
      updatedAt: "2027-01-01T00:00:00Z",
    });

    // Built manifest preserves herdr-pocket-* wire fileName + attaches atmamisFileName/canonicalFileName
    for (const [channel, suffix] of NINE_CHANNELS) {
      const entry = built.channels[channel];
      assert.ok(entry, `missing built channel ${channel}`);
      assert.equal(entry.fileName, `herdr-pocket-0.3.46-beta.32${suffix}`);
      assert.equal(entry.atmamisFileName, `atmamis-0.3.46-beta.32${suffix}`);
      assert.equal(entry.canonicalFileName, `atmamis-0.3.46-beta.32${suffix}`);
      assert.equal(resolvePreferredAssetFileName(entry), `atmamis-0.3.46-beta.32${suffix}`);
      assert.deepEqual(resolveAssetFileNameCandidates(entry), [
        `atmamis-0.3.46-beta.32${suffix}`,
        `herdr-pocket-0.3.46-beta.32${suffix}`,
      ]);
    }

    // parseReleaseManifest must NEVER overwrite wire fileName in place
    const parsed = parseReleaseManifest(JSON.stringify(built));
    assert.ok(parsed);
    for (const [channel, suffix] of NINE_CHANNELS) {
      const entry = parsed.channels[channel];
      assert.ok(entry);
      assert.equal(entry.fileName, `herdr-pocket-0.3.46-beta.32${suffix}`);
      assert.equal(resolvePreferredAssetFileName(entry), `atmamis-0.3.46-beta.32${suffix}`);
    }

    // Wire serialization guarantees frozen <= beta.31 parser retains ALL 9 channels
    const wireJson = JSON.stringify(serializeReleaseManifestForWire(parsed));
    const legacyParsed = parseReleaseManifestFrozenBeta31(wireJson);
    assert.ok(legacyParsed);
    assert.equal(Object.keys(legacyParsed.channels).length, 9);
    assert.equal(legacyParsed.channels["macos-arm64"]?.version, "0.3.46-beta.32");
    assert.equal(legacyParsed.channels["macos-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(legacyParsed.channels["android-arm64"]?.version, "0.3.46-beta.32");
    assert.equal(legacyParsed.channels["android-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.32-android-arm64.apk");
  });

  test("serializeReleaseManifestForWire repairs in-memory promoted entries that carry legacyFileName", () => {
    const promotedInMemory: ReleaseManifest = {
      schema: 1,
      releaseVersion: "0.3.46-beta.32",
      updatedAt: "2027-01-01T00:00:00Z",
      channels: {
        "macos-arm64": {
          version: "0.3.46-beta.32",
          tag: "v0.3.46-beta.32",
          fileName: "atmamis-0.3.46-beta.32-macos-arm64.dmg",
          atmamisFileName: "atmamis-0.3.46-beta.32-macos-arm64.dmg",
          legacyFileName: "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg",
          sha256: SHA_2,
        },
      },
    };
    const wire = serializeReleaseManifestForWire(promotedInMemory);
    assert.equal(wire.channels["macos-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(wire.channels["macos-arm64"]?.atmamisFileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    assert.equal(wire.channels["macos-arm64"]?.canonicalFileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
    // Input object was not mutated
    assert.equal(promotedInMemory.channels["macos-arm64"]?.fileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
  });

  test("arbitrary future safe brand slugs work adaptively across manifest, sums, channel helpers, and alias fallback", () => {
    const futureFile = "nova-orbit-1.2.3-macos-arm64.dmg";
    const futureBundle = "nova-orbit-1.2.3-beta.4.tar.gz";
    assert.equal(isValidAdaptiveReleaseAssetName(futureFile), true);
    assert.deepEqual(parseAdaptiveReleaseAssetName(futureFile), {
      brandSlug: "nova-orbit",
      version: "1.2.3",
      channel: "macos-arm64",
      suffix: "-macos-arm64.dmg",
      fileName: futureFile,
    });
    assert.deepEqual(channelFromAssetName(futureBundle), {
      channel: "bundle",
      version: "1.2.3-beta.4",
    });

    // Single future brand in SHA256SUMS + buildReleaseManifest + parseReleaseManifest
    const fromSums = releaseFromSums(`${SHA_3}  ${futureFile}\n${SHA_2}  ${futureBundle}\n`);
    assert.equal(fromSums?.version, "1.2.3");
    const builtFuture = buildReleaseManifest({
      releaseVersion: "1.2.3",
      sums: { [futureFile]: SHA_3 },
    });
    assert.equal(builtFuture.channels["macos-arm64"]?.fileName, futureFile);
    const reparsed = parseReleaseManifest(JSON.stringify(builtFuture));
    assert.equal(reparsed?.channels["macos-arm64"]?.fileName, futureFile);
    assert.equal(resolvePreferredAssetFileName(reparsed!.channels["macos-arm64"]!), futureFile);

    // Paired legacy + future brand keeps legacy wire fileName and canonicalFileName = future brand
    const builtPaired = buildReleaseManifest({
      releaseVersion: "1.2.3",
      sums: {
        "herdr-pocket-1.2.3-macos-arm64.dmg": SHA_3,
        [futureFile]: SHA_3,
      },
    });
    assert.equal(builtPaired.channels["macos-arm64"]?.fileName, "herdr-pocket-1.2.3-macos-arm64.dmg");
    assert.equal(builtPaired.channels["macos-arm64"]?.canonicalFileName, futureFile);
    assert.equal(builtPaired.channels["macos-arm64"]?.atmamisFileName, undefined);
    assert.equal(resolvePreferredAssetFileName(builtPaired.channels["macos-arm64"]!), futureFile);

    // Channel pickers rank atmamis-* > future brand slug > legacy herdr-pocket-*
    const picked = pickPreferredChannelAsset(
      [{ name: "herdr-pocket-1.2.3-macos-arm64.dmg" }, { name: futureFile }],
      "macos-arm64",
      "1.2.3",
    );
    assert.equal(picked?.fileName, futureFile);
    const pickedSums = pickPreferredChannelAssetFromSums(
      { "herdr-pocket-1.2.3-macos-arm64.dmg": SHA_1, [futureFile]: SHA_3 },
      "macos-arm64",
      "1.2.3",
    );
    assert.equal(pickedSums?.fileName, futureFile);

    // Alias discovery finds future brand in SHA256SUMS for legacy requests
    assert.deepEqual(
      findFallbackAssetsInSums({ [futureFile]: SHA_3 }, "herdr-pocket-1.2.3-macos-arm64.dmg"),
      [futureFile],
    );
    assert.deepEqual(releaseAssetBrandAliases("atmamis-1.2.3-macos-arm64.dmg"), [
      "herdr-pocket-1.2.3-macos-arm64.dmg",
    ]);
  });

  test("rejects path traversal, invalid characters, uppercase slugs, channel spoofing, bad SemVer, and bad SHA-256", () => {
    const badNames = [
      "",
      "../nova-orbit-1.2.3-macos-arm64.dmg",
      "dir/nova-orbit-1.2.3-macos-arm64.dmg",
      "nova\\orbit-1.2.3-macos-arm64.dmg",
      "nova..orbit-1.2.3-macos-arm64.dmg",
      "Nova-Orbit-1.2.3-macos-arm64.dmg",
      "-nova-1.2.3-macos-arm64.dmg",
      "nova--1.2.3-macos-arm64.dmg",
      "nova_orbit-1.2.3-macos-arm64.dmg",
      "nova orbit-1.2.3-macos-arm64.dmg",
      "nova\x00-1.2.3-macos-arm64.dmg",
      "nova-1.2.3-macos-arm64.dmg?x=1",
      "nova-1.2.3-beta..1-macos-arm64.dmg",
      "nova-1.2.3--macos-arm64.dmg",
      `${"a".repeat(41)}-1.2.3-macos-arm64.dmg`,
      "nova-1.2.3-macos-arm64.zip",
    ];
    for (const bad of badNames) {
      assert.equal(isValidAdaptiveReleaseAssetName(bad), false, `must reject ${JSON.stringify(bad)}`);
    }

    const parsedBad = parseReleaseManifest(
      JSON.stringify({
        schema: 1,
        releaseVersion: "1.2.3",
        updatedAt: "2027-01-01T00:00:00Z",
        channels: {
          "macos-arm64": {
            version: "1.2.3",
            tag: "v1.2.3",
            // Channel suffix mismatch (APK under macos-arm64)
            fileName: "nova-orbit-1.2.3-android-arm64.apk",
            sha256: SHA_1,
          },
          "android-arm64": {
            version: "1.2.3",
            tag: "v1.2.3",
            fileName: "nova-orbit-1.2.3-android-arm64.apk",
            // Bad SHA-256
            sha256: "deadbeef",
          },
          bundle: {
            version: "1.2.3",
            tag: "v1.2.3",
            fileName: "herdr-pocket-1.2.3.tar.gz",
            // Traversal alias ignored while valid wire fileName stays intact
            canonicalFileName: "../evil-1.2.3.tar.gz",
            atmamisFileName: "atmamis-9.9.9.tar.gz",
            sha256: SHA_1,
          },
        },
      }),
    );
    assert.ok(parsedBad);
    assert.equal(parsedBad.channels["macos-arm64"], undefined);
    assert.equal(parsedBad.channels["android-arm64"], undefined);
    assert.equal(parsedBad.channels.bundle?.fileName, "herdr-pocket-1.2.3.tar.gz");
    assert.equal(parsedBad.channels.bundle?.canonicalFileName, undefined);
    assert.equal(parsedBad.channels.bundle?.atmamisFileName, undefined);
  });
});
