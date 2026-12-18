/**
 * Permanent regression coverage for Issue #90.
 * AppImage's GTK hook must not leave GTK module paths pointed at the bundled
 * cache when the host selected an input method such as Fcitx or IBus.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const mainRs = readFileSync(join(repoRoot, "apps/desktop/src-tauri/src/main.rs"), "utf8");

function appimageOwnedPath(appdir: string, value: string): boolean {
  return value === appdir || value.startsWith(`${appdir}/`);
}

test("I90: sanitize AppImage GTK module paths before desktop startup", () => {
  assert.match(mainRs, /sanitize_appimage_gtk_environment\(\);/);
  assert.match(mainRs, /std::env::var_os\("APPDIR"\)/);
  for (const key of ["GTK_EXE_PREFIX", "GTK_PATH", "GTK_IM_MODULE_FILE"]) {
    assert.match(mainRs, new RegExp(`\\"${key}\\"`));
    assert.match(mainRs, new RegExp(`remove_var\\(key\\)`));
  }
  assert.match(mainRs, /appimage_owned_path\(&appdir, &value\)/);
  assert.match(mainRs, /herdr_pocket_desktop_lib::run\(\)/);
  assert.ok(
    mainRs.indexOf("sanitize_appimage_gtk_environment();") <
      mainRs.indexOf("herdr_pocket_desktop_lib::run()"),
    "GTK cleanup must run before GTK initialization",
  );
});

test("I90: preserve host GTK paths and avoid prefix collisions", () => {
  const appdir = "/tmp/herdr.AppDir";
  assert.equal(appimageOwnedPath(appdir, `${appdir}/usr/lib/gtk-3.0`), true);
  assert.equal(appimageOwnedPath(appdir, `${appdir}//usr/lib/gtk-3.0`), true);
  assert.equal(appimageOwnedPath(appdir, "/usr/lib/gtk-3.0"), false);
  assert.equal(appimageOwnedPath(appdir, "/tmp/herdr.AppDirectory/usr/lib"), false);
  assert.equal(appimageOwnedPath(appdir, "/tmp/herdr.AppDirExtra"), false);
});
