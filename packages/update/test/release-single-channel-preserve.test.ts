import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { planCarriedReleaseAssets } from "../../../scripts/sync-carried-release-assets.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

test("single-channel re-run on an existing beta tag preserves same-tag assets instead of downgrading to prevManifest", () => {
  const prevManifest = {
    schema: 1,
    releaseVersion: "0.3.45-beta.1",
    updatedAt: "2026-12-20T05:54:51Z",
    channels: {
      "android-arm64": {
        version: "0.3.45-beta.1",
        tag: "v0.3.45-beta.1",
        fileName: "herdr-pocket-0.3.45-beta.1-android-arm64.apk",
        sha256: "1".repeat(64),
      },
      "windows-x64-setup": {
        version: "0.3.45-beta.1",
        tag: "v0.3.45-beta.1",
        fileName: "herdr-pocket-0.3.45-beta.1-windows-x64-setup.exe",
        sha256: "2".repeat(64),
      },
      "windows-x64-msi": {
        version: "0.3.44",
        tag: "v0.3.44",
        fileName: "herdr-pocket-0.3.44-windows-x64.msi",
        sha256: "3".repeat(64),
      },
      bundle: {
        version: "0.3.45-beta.1",
        tag: "v0.3.45-beta.1",
        fileName: "herdr-pocket-0.3.45-beta.1.tar.gz",
        sha256: "4".repeat(64),
      },
    },
  };

  const recentReleases = [
    {
      tag_name: "v0.3.45-beta.2",
      draft: false,
      prerelease: true,
      assets: [
        { name: "herdr-pocket-0.3.45-beta.2-android-arm64.apk", digest: `sha256:${"a".repeat(64)}` },
        { name: "herdr-pocket-0.3.45-beta.2-windows-x64-setup.exe", digest: `sha256:${"b".repeat(64)}` },
        { name: "herdr-pocket-0.3.45-beta.2.tar.gz", digest: `sha256:${"c".repeat(64)}` },
      ],
    },
    {
      tag_name: "v0.3.45-beta.1",
      draft: false,
      prerelease: true,
      assets: [
        { name: "herdr-pocket-0.3.45-beta.1-android-arm64.apk", digest: `sha256:${"1".repeat(64)}` },
      ],
    },
  ];

  // Simulates `workflow_dispatch` with `channels=ios, upload_testflight=true` on already-published v0.3.45-beta.2
  const plan = planCarriedReleaseAssets({
    distFiles: [
      "herdr-pocket-0.3.45-beta.2-ios-arm64.ipa",
      "herdr-pocket-0.3.45-beta.2-macos-arm64.dmg",
    ],
    prevManifest,
    recentReleases,
    currentTag: "v0.3.45-beta.2",
  });

  const byChannel = Object.fromEntries(plan.map((item) => [item.channel, item]));
  assert.equal(byChannel["ios-arm64"], undefined, "newly built ios IPA stays untouched");
  assert.equal(byChannel["macos-arm64"], undefined, "preserved macOS DMG stays untouched");
  assert.deepEqual(byChannel["android-arm64"], {
    channel: "android-arm64",
    version: "0.3.45-beta.2",
    tag: "v0.3.45-beta.2",
    fileName: "herdr-pocket-0.3.45-beta.2-android-arm64.apk",
    sha256: "a".repeat(64),
  });
  assert.deepEqual(byChannel["windows-x64-setup"], {
    channel: "windows-x64-setup",
    version: "0.3.45-beta.2",
    tag: "v0.3.45-beta.2",
    fileName: "herdr-pocket-0.3.45-beta.2-windows-x64-setup.exe",
    sha256: "b".repeat(64),
  });
  assert.deepEqual(byChannel.bundle, {
    channel: "bundle",
    version: "0.3.45-beta.2",
    tag: "v0.3.45-beta.2",
    fileName: "herdr-pocket-0.3.45-beta.2.tar.gz",
    sha256: "c".repeat(64),
  });
  assert.equal(
    byChannel["windows-x64-msi"],
    undefined,
    "stale stable MSI must NOT be carried onto a prerelease when current windows-x64-setup is present",
  );
});

test("build-release-manifest omits stale carried windows-x64-msi on prereleases when current windows-x64-setup is built", () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rel-manifest-"));
  try {
    const distDir = join(dir, "dist");
    const prevPath = join(dir, "prev-manifest.json");
    const outPath = join(dir, "RELEASE-MANIFEST.json");
    execFileSync("mkdir", ["-p", distDir]);
    writeFileSync(join(distDir, "herdr-pocket-0.3.46-beta.1-windows-x64-setup.exe"), "setup-bin");
    writeFileSync(join(distDir, "herdr-pocket-0.3.46-beta.1-ios-arm64.ipa"), "ipa-bin");
    writeFileSync(
      prevPath,
      JSON.stringify({
        schema: 1,
        releaseVersion: "0.3.45-beta.2",
        updatedAt: "2026-12-20T11:00:00Z",
        channels: {
          "windows-x64-msi": {
            version: "0.3.44",
            tag: "v0.3.44",
            fileName: "herdr-pocket-0.3.44-windows-x64.msi",
            sha256: "9".repeat(64),
          },
          "android-arm64": {
            version: "0.3.45-beta.2",
            tag: "v0.3.45-beta.2",
            fileName: "herdr-pocket-0.3.45-beta.2-android-arm64.apk",
            sha256: "8".repeat(64),
          },
        },
      }),
    );

    execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts/build-release-manifest.mjs"),
        "--version",
        "0.3.46-beta.1",
        "--dist",
        distDir,
        "--prev",
        prevPath,
        "--out",
        outPath,
      ],
      { stdio: "pipe" },
    );

    const manifest = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(manifest.channels["windows-x64-setup"]?.version, "0.3.46-beta.1");
    assert.equal(manifest.channels["ios-arm64"]?.version, "0.3.46-beta.1");
    assert.equal(
      manifest.channels["windows-x64-msi"],
      undefined,
      "stale stable windows-x64-msi must not leak into prerelease manifest",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release.yml preserves all existing current-version tag assets during partial single-channel reruns", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  assert.match(workflow, /--pattern "herdr-pocket-\$VERSION\*"/);
  assert.match(workflow, /Preserved notarized asset:/);
  assert.match(workflow, /Preserved existing \$TAG asset:/);
});
