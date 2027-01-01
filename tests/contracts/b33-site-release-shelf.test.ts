import { test } from "node:test";
import assert from "node:assert/strict";
import { SITE, completeShelf, releaseAssetUrl } from "../../apps/site/src/config.ts";

test("website never presents an incomplete tag or a lookalike archive as an installable release", () => {
  const packages = [".tar.gz", "-macos-arm64.dmg", "-windows-x64-setup.exe", "-android-arm64.apk"];
  for (const version of [SITE.latestVersion, SITE.stableVersion]) {
    const files = packages.map(suffix => new URL(releaseAssetUrl(suffix, version)).pathname.split("/").at(-1)!);
    const all = new Set([...files, "SHA256SUMS"]);
    assert.ok(completeShelf(version, all, packages));
    assert.equal(completeShelf(version, all, []), false);
    for (const missing of all) {
      const uploading = new Set(all);
      uploading.delete(missing);
      uploading.add("older-" + missing);
      assert.equal(completeShelf(version, uploading, packages), false);
    }
  }
});
