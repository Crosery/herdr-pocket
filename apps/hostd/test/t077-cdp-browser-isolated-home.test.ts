import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildChromiumLaunchArgs,
  findChromiumBinary,
  resolvePlaywrightBrowserRoots,
} from "../src/portal/cdpBrowser.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("resolvePlaywrightBrowserRoots prioritizes PLAYWRIGHT_BROWSERS_PATH ahead of platform cache defaults and ignores sentinel '0'", () => {
  const customRoot = join(tmpdir(), "custom-pw-cache");
  const fakeHome = join(tmpdir(), "isolated-home");

  assert.deepEqual(
    resolvePlaywrightBrowserRoots("darwin", { PLAYWRIGHT_BROWSERS_PATH: customRoot }, fakeHome),
    [customRoot, join(fakeHome, "Library/Caches/ms-playwright")],
  );
  assert.deepEqual(
    resolvePlaywrightBrowserRoots("darwin", { PLAYWRIGHT_BROWSERS_PATH: "0" }, fakeHome),
    [join(fakeHome, "Library/Caches/ms-playwright")],
  );
  assert.deepEqual(
    resolvePlaywrightBrowserRoots("darwin", { PLAYWRIGHT_BROWSERS_PATH: "   " }, fakeHome),
    [join(fakeHome, "Library/Caches/ms-playwright")],
  );
  assert.deepEqual(
    resolvePlaywrightBrowserRoots(
      "linux",
      { PLAYWRIGHT_BROWSERS_PATH: customRoot, XDG_CACHE_HOME: join(fakeHome, "xdg-cache") },
      fakeHome,
    ),
    [customRoot, join(fakeHome, "xdg-cache", "ms-playwright")],
  );
  assert.deepEqual(
    resolvePlaywrightBrowserRoots(
      "win32",
      { PLAYWRIGHT_BROWSERS_PATH: customRoot, LOCALAPPDATA: join(fakeHome, "LocalAppData") },
      fakeHome,
    ),
    [customRoot, join(fakeHome, "LocalAppData", "ms-playwright")],
  );
});

test("findChromiumBinary resolves headless-shell from PLAYWRIGHT_BROWSERS_PATH ahead of HOME cache even under empty isolated HOME", async (t) => {
  const root = makeTempDir("hp-pw-discovery-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const emptyHome = join(root, "empty-home");
  const populatedHome = join(root, "populated-home");
  const customPw = join(root, "custom-pw");
  mkdirSync(emptyHome, { recursive: true });

  const customBin = join(
    customPw,
    "chromium_headless_shell-9999",
    "chrome-headless-shell-mac-arm64",
    "chrome-headless-shell",
  );
  mkdirSync(join(customPw, "chromium_headless_shell-9999", "chrome-headless-shell-mac-arm64"), { recursive: true });
  writeFileSync(customBin, "#!/bin/sh\n");

  const homeBin = join(
    populatedHome,
    "Library/Caches/ms-playwright",
    "chromium_headless_shell-1000",
    "chrome-headless-shell-mac-arm64",
    "chrome-headless-shell",
  );
  mkdirSync(join(populatedHome, "Library/Caches/ms-playwright", "chromium_headless_shell-1000", "chrome-headless-shell-mac-arm64"), {
    recursive: true,
  });
  writeFileSync(homeBin, "#!/bin/sh\n");

  // Isolated empty HOME + PLAYWRIGHT_BROWSERS_PATH -> finds custom headless-shell
  const resolvedIsolated = await findChromiumBinary(
    "darwin",
    { HOME: emptyHome, PLAYWRIGHT_BROWSERS_PATH: customPw },
    { preferHeadlessShell: true },
  );
  assert.equal(resolvedIsolated, customBin);

  // Populated HOME + PLAYWRIGHT_BROWSERS_PATH -> PLAYWRIGHT_BROWSERS_PATH takes priority
  const resolvedPriority = await findChromiumBinary(
    "darwin",
    { HOME: populatedHome, PLAYWRIGHT_BROWSERS_PATH: customPw },
    { preferHeadlessShell: true },
  );
  assert.equal(resolvedPriority, customBin);

  // headedOnly skips headless-shell even when PLAYWRIGHT_BROWSERS_PATH points to one
  const resolvedHeaded = await findChromiumBinary(
    "darwin",
    { HOME: emptyHome, PLAYWRIGHT_BROWSERS_PATH: customPw },
    { preferHeadlessShell: true, headedOnly: true },
  );
  assert.notEqual(resolvedHeaded, customBin);
});

test("buildChromiumLaunchArgs emits --use-mock-keychain for headless macOS launches only so isolated HOME does not stall on Keychain", () => {
  const base = {
    isHeadlessShell: false,
    runtimeDir: join(tmpdir(), "hp-rt"),
    viewportW: 1280,
    viewportH: 820,
    needsNoSandbox: false,
  };

  const macHeadless = buildChromiumLaunchArgs({ ...base, headed: false, platform: "darwin" });
  assert.ok(macHeadless.includes("--headless=new"));
  assert.ok(macHeadless.includes("--use-mock-keychain"));

  const macShell = buildChromiumLaunchArgs({ ...base, isHeadlessShell: true, headed: false, platform: "darwin" });
  assert.ok(macShell.includes("--use-mock-keychain"));

  const macHeaded = buildChromiumLaunchArgs({ ...base, headed: true, platform: "darwin" });
  assert.equal(macHeaded.includes("--use-mock-keychain"), false);

  const linuxHeadless = buildChromiumLaunchArgs({ ...base, headed: false, platform: "linux" });
  assert.equal(linuxHeadless.includes("--use-mock-keychain"), false);

  const winHeadless = buildChromiumLaunchArgs({ ...base, headed: false, platform: "win32" });
  assert.equal(winHeadless.includes("--use-mock-keychain"), false);
});
