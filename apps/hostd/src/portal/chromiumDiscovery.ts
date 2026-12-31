import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { brandEnv } from "@herdr-pocket/protocol";
import { findPrograms } from "../create.ts";

export interface FindChromiumOptions {
  /** Prefer headless-shell binary first (zero Dock icon / zero focus steal on macOS/Windows/Linux). */
  preferHeadlessShell?: boolean;
  /** Require a full GUI browser binary (skip headless-shell, e.g. for headed pop-out windows). */
  headedOnly?: boolean;
}

/**
 * Resolves Playwright browser cache root directories in priority order.
 * Explicit `PLAYWRIGHT_BROWSERS_PATH` (excluding Playwright's `"0"` local-package sentinel)
 * takes precedence over the platform default cache directory under `HOME`.
 */
export function resolvePlaywrightBrowserRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const roots: string[] = [];
  const custom = typeof env.PLAYWRIGHT_BROWSERS_PATH === "string" ? env.PLAYWRIGHT_BROWSERS_PATH.trim() : "";
  if (custom && custom !== "0") {
    roots.push(custom);
  }
  const defaultRoot =
    platform === "darwin"
      ? join(home, "Library/Caches/ms-playwright")
      : platform === "win32"
        ? join(env.LOCALAPPDATA || join(home, "AppData\\Local"), "ms-playwright")
        : env.XDG_CACHE_HOME
          ? join(env.XDG_CACHE_HOME, "ms-playwright")
          : join(home, ".cache/ms-playwright");
  if (!roots.includes(defaultRoot)) {
    roots.push(defaultRoot);
  }
  return roots;
}

function findPlaywrightBinary(roots: string[], prefix: string, relCandidates: string[]): string | null {
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let dirs: string[];
    try {
      dirs = readdirSync(root)
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch {
      continue;
    }
    for (const dir of dirs) {
      for (const rel of relCandidates) {
        const candidate = join(root, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export async function findChromiumBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  opts: FindChromiumOptions = {},
): Promise<string | null> {
  const chromeOverride = brandEnv("CHROME_BIN", env);
  if (chromeOverride && existsSync(chromeOverride)) {
    return chromeOverride;
  }
  const home = env.HOME || homedir();
  const pwRoots = resolvePlaywrightBrowserRoots(platform, env, home);
  const findPwHeadlessShell = (): string | null => {
    if (opts.headedOnly) return null;
    if (platform === "darwin") {
      return findPlaywrightBinary(pwRoots, "chromium_headless_shell-", [
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-mac/headless_shell",
      ]);
    }
    if (platform === "win32") {
      return findPlaywrightBinary(pwRoots, "chromium_headless_shell-", [
        "chrome-headless-shell-win64/chrome-headless-shell.exe",
      ]);
    }
    return findPlaywrightBinary(pwRoots, "chromium_headless_shell-", [
      "chrome-linux/chrome-headless-shell",
      "chrome-headless-shell-linux-x64/chrome-headless-shell",
      "chrome-headless-shell-linux-arm64/chrome-headless-shell",
    ]);
  };

  if (opts.preferHeadlessShell && !opts.headedOnly) {
    const shellBin = findPwHeadlessShell();
    if (shellBin) return shellBin;
  }

  if (platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      join(home, "Applications/Chromium.app/Contents/MacOS/Chromium"),
      join(home, "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
      join(home, "Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
      join(home, "Applications/Arc.app/Contents/MacOS/Arc"),
    ];
    for (const c of candidates) if (existsSync(c)) return c;

    const pwShell = findPwHeadlessShell();
    if (pwShell) return pwShell;
    const pwFull = findPlaywrightBinary(pwRoots, "chromium-", [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    ]);
    if (pwFull) return pwFull;

    const extraApps = [
      "/Applications/Tabbit Browser.app/Contents/MacOS/Tabbit Browser",
      "/Applications/Tabbit.app/Contents/MacOS/Tabbit",
      "/Applications/ego lite.app/Contents/MacOS/ego lite",
      join(home, "Applications/Tabbit Browser.app/Contents/MacOS/Tabbit Browser"),
      join(home, "Applications/Tabbit.app/Contents/MacOS/Tabbit"),
      join(home, "Applications/ego lite.app/Contents/MacOS/ego lite"),
    ];
    for (const c of extraApps) if (existsSync(c)) return c;
  } else if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || join(home, "AppData\\Local");
    const candidates = [
      join(pf, "Google\\Chrome\\Application\\chrome.exe"),
      join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
      join(local, "Google\\Chrome\\Application\\chrome.exe"),
      join(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
      join(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
      join(pf, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
      join(local, "Chromium\\Application\\chrome.exe"),
    ];
    for (const c of candidates) if (existsSync(c)) return c;

    const pwWin = findPlaywrightBinary(pwRoots, "chromium-", [
      "chrome-win/chrome.exe",
      "chrome-win64/chrome.exe",
    ]);
    if (pwWin) return pwWin;
    const pwWinShell = findPwHeadlessShell();
    if (pwWinShell) return pwWinShell;
  }

  const binNames = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "brave-browser",
  ];
  const bins = await findPrograms(binNames);
  for (const name of binNames) {
    const p = bins.get(name);
    if (p) return p;
  }
  for (const p of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"]) {
    if (existsSync(p)) return p;
  }
  if (platform === "linux") {
    const pwShell = findPwHeadlessShell();
    if (pwShell) return pwShell;
    const pwFull = findPlaywrightBinary(pwRoots, "chromium-", [
      "chrome-linux/chrome",
      "chrome-linux64/chrome",
    ]);
    if (pwFull) return pwFull;
  }
  return null;
}
