import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RELEASE_YML_PATH = path.join(REPO_ROOT, ".github/workflows/release.yml");
const TESTFLIGHT_YML_PATH = path.join(REPO_ROOT, ".github/workflows/testflight.yml");
const IOS_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/ios-sign-and-upload.sh");

describe("R-06 Release workflow CI gate & TestFlight monotonic build suffix", () => {
  test("release.yml gates all build/publish jobs behind Core CI gate and enables tag-push TestFlight upload", () => {
    const yml = fs.readFileSync(RELEASE_YML_PATH, "utf8");
    assert.match(yml, /^\s{2}gate:\n\s{4}name:\s*Core CI release gate/m);
    for (const job of ["bundle", "image", "android", "ios", "harmony", "desktop"]) {
      assert.match(yml, new RegExp(`^  ${job}:\\n\\s+needs: \\[meta, gate\\]`, "m"), `${job} must wait for gate`);
    }
    assert.match(yml, /needs:\s*\[meta,\s*gate,\s*bundle,\s*image,\s*android,\s*ios,\s*harmony,\s*desktop\]/);
    assert.match(yml, /needs\.gate\.result == 'success'/);
    assert.match(yml, /if:\s*github\.event_name == 'push' \|\| inputs\.upload_testflight == true \|\| inputs\.upload_testflight == 'true'/);
    assert.match(yml, /IOS_BUILD_NUMBER_SUFFIX:\s*"\$\{\{\s*github\.run_number\s*\}\}\.\$\{\{\s*github\.run_attempt\s*\}\}"/);

    // Unsigned IPA artifact must be uploaded before TestFlight step so transient ASC outages never lose sideload IPA.
    const iosSection = yml.slice(yml.indexOf("\n  ios:\n"), yml.indexOf("\n  harmony:\n"));
    const artifactPos = iosSection.indexOf("name: ios");
    const tfPos = iosSection.indexOf("Sign and upload to TestFlight");
    assert.ok(artifactPos > 0 && tfPos > artifactPos, "unsigned IPA artifact upload must precede TestFlight upload");

    const tfYml = fs.readFileSync(TESTFLIGHT_YML_PATH, "utf8");
    assert.match(tfYml, /IOS_BUILD_NUMBER_SUFFIX:\s*"\$\{\{\s*github\.run_number\s*\}\}\.\$\{\{\s*github\.run_attempt\s*\}\}"/);

    // Android release APK must pass arm64-v8a + compressed native/JS packaging + minify/shrink flags (R-06 / #30).
    assert.match(yml, /-PreactNativeArchitectures=arm64-v8a/);
    assert.match(yml, /-Pexpo\.webp\.animated=true/);
    assert.match(yml, /-Pexpo\.useLegacyPackaging=true/);
    assert.match(yml, /-Pandroid\.enableBundleCompression=true/);
    assert.match(yml, /-Pandroid\.enableMinifyInReleaseBuilds=true/);
    assert.match(yml, /-Pandroid\.enableShrinkResourcesInReleaseBuilds=true/);
  });

  test("ios-sign-and-upload.sh fails fast on Apple 409 duplicate and appends monotonic build suffix cleanly", (t) => {
    const src = fs.readFileSync(IOS_SCRIPT_PATH, "utf8");
    assert.match(src, /ENTITY_ERROR\\\.ATTRIBUTE\\\.INVALID\\\.DUPLICATE\|-19232/);

    if (process.platform !== "darwin") {
      t.skip("plutil Info.plist integration check requires macOS");
      return;
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hp-ios-tf-suffix-"));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const appDir = path.join(tmpRoot, "HerdrPocket.app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.crosery.herdrpocket</string>
  <key>CFBundleShortVersionString</key><string>0.3.46-beta.30</string>
  <key>CFBundleVersion</key><string>304630</string>
</dict></plist>`,
      "utf8",
    );

    execFileSync(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        `export IOS_BUILD_NUMBER_SUFFIX="415.2"\nIOS_SIGN_LIB_ONLY=1 source "$1"\nnormalize_app_bundle_versions "$2"`,
        "--",
        IOS_SCRIPT_PATH,
        appDir,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const shortVer = execFileSync("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(appDir, "Info.plist")], { encoding: "utf8" }).trim();
    const buildVer = execFileSync("plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", path.join(appDir, "Info.plist")], { encoding: "utf8" }).trim();
    assert.equal(shortVer, "0.3.46");
    assert.equal(buildVer, "304630.415.2");
  });
});
