import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts/ios-sign-and-upload.sh");

function runBashWithScriptLib(snippet: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      "bash",
      ["-euo", "pipefail", "-c", `IOS_SIGN_LIB_ONLY=1 source "$1"\n${snippet}`, "--", SCRIPT_PATH],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

describe("iOS TestFlight version normalization (ITMS-90060 prevention)", () => {
  test("scripts/ios-sign-and-upload.sh passes bash -n syntax check and fails fast on ITMS-90060", () => {
    execFileSync("bash", ["-n", SCRIPT_PATH], { stdio: "pipe" });
    const src = fs.readFileSync(SCRIPT_PATH, "utf8");
    assert.match(src, /normalize_app_bundle_versions "\$APP_DST"/);
    assert.match(src, /ITMS-90060/);
  });

  test("normalize_ios_short_version strips prerelease/metadata suffixes and rejects malformed versions", () => {
    const cases: Array<[string, string]> = [
      ["0.3.45-beta.2", "0.3.45"],
      ["v0.3.45-beta.1", "0.3.45"],
      ["1.2.3-rc.4+build.9", "1.2.3"],
      ["0.3.45", "0.3.45"],
      ["2.0", "2.0"],
    ];
    for (const [input, expected] of cases) {
      const res = runBashWithScriptLib(`normalize_ios_short_version ${JSON.stringify(input)}`);
      assert.equal(res.status, 0, `expected success for ${input}, got stderr=${res.stderr}`);
      assert.equal(res.stdout, expected);
    }

    const bad = runBashWithScriptLib(`normalize_ios_short_version "beta-only"`);
    assert.notEqual(bad.status, 0, "malformed CFBundleShortVersionString must fail fast");

    const okBuild = runBashWithScriptLib(`validate_ios_bundle_version "304502"`);
    assert.equal(okBuild.status, 0);
    assert.equal(okBuild.stdout, "304502");

    const badBuild = runBashWithScriptLib(`validate_ios_bundle_version "304502-beta.2"`);
    assert.notEqual(badBuild.status, 0, "non-numeric CFBundleVersion must fail fast");
  });

  test("normalize_app_bundle_versions rewrites Info.plist and nested .appex plists on macOS while keeping CFBundleVersion intact", (t) => {
    if (process.platform !== "darwin") {
      t.skip("plutil Info.plist integration check requires macOS");
      return;
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hp-ios-tf-plist-"));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const appDir = path.join(tmpRoot, "HerdrPocket.app");
    const appexDir = path.join(appDir, "PlugIns", "ShareExt.appex");
    fs.mkdirSync(appexDir, { recursive: true });

    const makePlist = (shortVer: string, buildVer: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.herdr.pocket</string>
  <key>CFBundleShortVersionString</key>
  <string>${shortVer}</string>
  <key>CFBundleVersion</key>
  <string>${buildVer}</string>
</dict>
</plist>
`;

    fs.writeFileSync(path.join(appDir, "Info.plist"), makePlist("0.3.45-beta.2", "304502"), "utf8");
    fs.writeFileSync(path.join(appexDir, "Info.plist"), makePlist("0.3.45-beta.2", "304501"), "utf8");

    const res = runBashWithScriptLib(`normalize_app_bundle_versions ${JSON.stringify(appDir)}`);
    assert.equal(res.status, 0, `normalize_app_bundle_versions failed: ${res.stderr}`);
    assert.match(res.stdout, /0\.3\.45-beta\.2 -> 0\.3\.45 \(CFBundleVersion=304502\)/);

    const readKey = (plistPath: string, key: string) =>
      execFileSync("plutil", ["-extract", key, "raw", "-o", "-", plistPath], { encoding: "utf8" }).trim();

    assert.equal(readKey(path.join(appDir, "Info.plist"), "CFBundleShortVersionString"), "0.3.45");
    assert.equal(readKey(path.join(appDir, "Info.plist"), "CFBundleVersion"), "304502");
    assert.equal(readKey(path.join(appexDir, "Info.plist"), "CFBundleShortVersionString"), "0.3.45");
    assert.equal(readKey(path.join(appexDir, "Info.plist"), "CFBundleVersion"), "304502");
  });
});
