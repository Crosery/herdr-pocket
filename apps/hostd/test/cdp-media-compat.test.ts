/**
 * Failing-First Hostd Unit & Mock-CDP Runtime Tests for HTML5 Video Playback
 * (H.264/HEVC/AAC/MSE) and Clean Chromium Identity (`B-BVC-01`, `B-BVC-02`).
 *
 * Paired repository-level bug ledger & suite:
 *   `tests/bugs/browser-video-web-compat-bugs.md`
 *   `tests/bugs/browser-video-web-compat-bugs.test.ts`
 *
 * Run standalone or via hostd test suite:
 *   node --test apps/hostd/test/cdp-media-compat.test.ts
 *   pnpm --filter @herdr-pocket/hostd test
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import type { WebSocket as WsSocket } from "ws";

// Support running directly inside a clean git worktree whose main checkout holds node_modules.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
if (!existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
  const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
  const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
  let fallbackHostdPkgUrl: string | null = null;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  } catch {
    // Ignore worktree lookup failure and let default Node resolution run.
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTO_URL, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/update") {
        return { url: UPDATE_URL, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          fallbackHostdPkgUrl &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:")
        ) {
          return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
        }
        throw err;
      }
    },
  });
}

interface BrowserMediaCapabilities {
  proprietaryCodecs: boolean;
  h264: boolean;
  aac: boolean;
  hevc?: boolean;
  vp9?: boolean;
  av1?: boolean;
  engine: string;
}

interface MockCefEndpoint {
  wsEndpoint: string;
  host: string;
  controlPort: number;
  cdpPort: number;
  token: string;
  profileDir: string;
  cefVersion?: string;
  proprietaryCodecs?: boolean;
}

interface SelectedCdpBackend {
  kind: "system" | "cef" | "fallback";
  bin?: string;
  endpoint?: MockCefEndpoint;
}

interface ChromiumClientHintsMetadata {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

interface CdpBrowserCompatExports {
  CdpSession: typeof import("../src/portal/cdpBrowser.ts").CdpSession;
  discoverRunningCefCdpEndpoint: typeof import("../src/portal/cdpBrowser.ts").discoverRunningCefCdpEndpoint;
  classifyBrowserMediaCapabilities?: (binOrEngine: unknown) => BrowserMediaCapabilities;
  findFullCodecChromiumBinary?: (
    platform?: NodeJS.Platform,
    env?: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  selectCdpBrowserBackend?: (input: {
    explicitChromeBin?: string | null;
    enginePreference?: string | null;
    cefEndpoint?: MockCefEndpoint | null;
    fullCodecSystemBin?: string | null;
    fallbackChromiumBin?: string | null;
  }) => SelectedCdpBackend | null;
  buildCleanChromiumUserAgent?: (rawUa?: string | null, platform?: NodeJS.Platform) => string;
  buildChromiumClientHintsMetadata?: (
    cleanUa: string,
    platform?: NodeJS.Platform,
  ) => ChromiumClientHintsMetadata;
  buildChromiumLaunchArgs?: (opts: {
    isHeadlessShell: boolean;
    runtimeDir: string;
    viewportW: number;
    viewportH: number;
    needsNoSandbox: boolean;
    userAgent: string;
    headed?: boolean;
    muteAudio?: boolean;
  }) => string[];
}

const { WebSocketServer } = await import("ws");
const cdpMod = (await import("../src/portal/cdpBrowser.ts")) as unknown as CdpBrowserCompatExports;

const FAKE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  "base64",
);

describe("hostd cdpBrowser codec capability & full-codec discovery (B-BVC-01)", () => {
  test("classifyBrowserMediaCapabilities classifies Chrome/Edge/Brave/Arc as full-codec system-chromium, stock CEF as codec-less cef, and headless-shell as codec-less headless-shell", () => {
    assert.equal(
      typeof cdpMod.classifyBrowserMediaCapabilities,
      "function",
      "cdpBrowser.ts must export classifyBrowserMediaCapabilities()",
    );
    const classify = cdpMod.classifyBrowserMediaCapabilities!;

    const systemPaths = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    ];
    for (const bin of systemPaths) {
      const cap = classify(bin);
      assert.equal(cap.proprietaryCodecs, true, `${bin}: expected proprietaryCodecs=true`);
      assert.equal(cap.h264, true, `${bin}: expected h264=true`);
      assert.equal(cap.aac, true, `${bin}: expected aac=true`);
      assert.equal(cap.hevc, true, `${bin}: expected hevc=true`);
      assert.equal(cap.vp9, true, `${bin}: expected vp9=true`);
      assert.equal(cap.av1, true, `${bin}: expected av1=true`);
      assert.equal(cap.engine, "system-chromium", `${bin}: expected engine="system-chromium"`);
    }

    for (const stockCef of [
      "herdr-pocket-cef",
      "herdr-pocket-cef (158.0.6)",
      { engine: "cef", cefVersion: "158.0.6" },
      { bin: "herdr-pocket-cef (158)", proprietaryCodecs: false },
    ]) {
      const cap = classify(stockCef);
      assert.equal(cap.proprietaryCodecs, false, "Stock CEF must report proprietaryCodecs=false");
      assert.equal(cap.h264, false, "Stock CEF must report h264=false");
      assert.equal(cap.aac, false, "Stock CEF must report aac=false");
      assert.equal(cap.engine, "cef", "Stock CEF must report engine=\"cef\"");
    }

    const customFullCef = classify({ bin: "herdr-pocket-cef (158.0.6)", proprietaryCodecs: true });
    assert.equal(customFullCef.proprietaryCodecs, true);
    assert.equal(customFullCef.h264, true);
    assert.equal(customFullCef.aac, true);
    assert.equal(customFullCef.engine, "cef");

    for (const shellBin of [
      "/Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "/home/user/.cache/ms-playwright/chromium_headless_shell-1200/chrome-linux/chrome-headless-shell",
      "/home/user/.cache/ms-playwright/chromium_headless_shell-1200/chrome-mac/headless_shell",
      "C:\\Users\\dev\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1200\\chrome-headless-shell-win64\\chrome-headless-shell.exe",
    ]) {
      const cap = classify(shellBin);
      assert.equal(cap.proprietaryCodecs, false, `${shellBin}: expected proprietaryCodecs=false`);
      assert.equal(cap.h264, false, `${shellBin}: expected h264=false`);
      assert.equal(cap.aac, false, `${shellBin}: expected aac=false`);
      assert.equal(cap.engine, "headless-shell", `${shellBin}: expected engine="headless-shell"`);
    }
  });

  test("findFullCodecChromiumBinary respects HERDR_POCKET_CHROME_BIN and never prefers chromium_headless_shell", async () => {
    assert.equal(
      typeof cdpMod.findFullCodecChromiumBinary,
      "function",
      "cdpBrowser.ts must export findFullCodecChromiumBinary()",
    );
    const findFull = cdpMod.findFullCodecChromiumBinary!;

    const dir = mkdtempSync(join(tmpdir(), "hp-hostd-fullcodec-"));
    try {
      // 1. Explicit HERDR_POCKET_CHROME_BIN override wins.
      const customChrome = join(dir, "Google Chrome");
      writeFileSync(customChrome, "#!/bin/sh\n", "utf8");
      const fromOverride = await findFull("darwin", { HERDR_POCKET_CHROME_BIN: customChrome, HOME: dir });
      assert.equal(fromOverride, customChrome);

      // 2. Hermetic win32 env with both Microsoft Edge and Playwright headless-shell picks Edge, never headless-shell.
      const pf = join(dir, "PF");
      const pf86 = join(dir, "PF86");
      const local = join(dir, "Local");
      const edgeExe = join(pf86, "Microsoft", "Edge", "Application", "msedge.exe");
      const shellExe = join(
        local,
        "ms-playwright",
        "chromium_headless_shell-1999",
        "chrome-headless-shell-win64",
        "chrome-headless-shell.exe",
      );
      mkdirSync(path.dirname(edgeExe), { recursive: true });
      mkdirSync(path.dirname(shellExe), { recursive: true });
      writeFileSync(edgeExe, "", "utf8");
      writeFileSync(shellExe, "", "utf8");

      const winFound = await findFull("win32", {
        ProgramFiles: pf,
        "ProgramFiles(x86)": pf86,
        LOCALAPPDATA: local,
        HOME: dir,
        PATH: "",
      });
      assert.equal(winFound, edgeExe, "Must prefer full-codec Edge over playwright headless-shell");

      // 3. Hermetic win32 env with ONLY headless-shell returns null (never returns codec-less headless-shell).
      rmSync(edgeExe, { force: true });
      const winShellOnly = await findFull("win32", {
        ProgramFiles: pf,
        "ProgramFiles(x86)": pf86,
        LOCALAPPDATA: local,
        HOME: dir,
        PATH: "",
      });
      assert.equal(
        /headless[_-]?shell/i.test(winShellOnly ?? ""),
        false,
        "findFullCodecChromiumBinary must never return chrome-headless-shell",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("selectCdpBrowserBackend routes auto mode to full-codec system Chrome over codec-less CEF and honors explicit preferences/fallbacks", () => {
    assert.equal(
      typeof cdpMod.selectCdpBrowserBackend,
      "function",
      "cdpBrowser.ts must export selectCdpBrowserBackend()",
    );
    const select = cdpMod.selectCdpBrowserBackend!;

    const stockCef: MockCefEndpoint = {
      wsEndpoint: "ws://127.0.0.1:59991/devtools/browser/stock-cef",
      host: "127.0.0.1:59991",
      controlPort: 59990,
      cdpPort: 59991,
      token: "test-placeholder-token",
      profileDir: "/tmp/cef-profile",
      cefVersion: "158.0.6",
    };
    const fullCef: MockCefEndpoint = {
      ...stockCef,
      wsEndpoint: "ws://127.0.0.1:59992/devtools/browser/full-cef",
      proprietaryCodecs: true,
    };
    const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const explicitChrome = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
    const fallbackShell = "/Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell";

    assert.deepEqual(
      select({
        explicitChromeBin: explicitChrome,
        enginePreference: "cef",
        cefEndpoint: fullCef,
        fullCodecSystemBin: systemChrome,
        fallbackChromiumBin: fallbackShell,
      }),
      { kind: "system", bin: explicitChrome },
      "explicitChromeBin must take highest priority",
    );

    assert.deepEqual(
      select({
        explicitChromeBin: null,
        enginePreference: "auto",
        cefEndpoint: stockCef,
        fullCodecSystemBin: systemChrome,
        fallbackChromiumBin: fallbackShell,
      }),
      { kind: "system", bin: systemChrome },
      "auto mode must select full-codec system Chrome over codec-less CEF",
    );

    assert.deepEqual(
      select({
        explicitChromeBin: null,
        enginePreference: "cef",
        cefEndpoint: stockCef,
        fullCodecSystemBin: systemChrome,
        fallbackChromiumBin: fallbackShell,
      }),
      { kind: "cef", endpoint: stockCef },
      "enginePreference=\"cef\" must select CEF when running",
    );

    assert.deepEqual(
      select({
        explicitChromeBin: null,
        enginePreference: "auto",
        cefEndpoint: stockCef,
        fullCodecSystemBin: null,
        fallbackChromiumBin: fallbackShell,
      }),
      { kind: "cef", endpoint: stockCef },
      "auto mode with no full-codec system Chrome must fall back cleanly to CEF",
    );

    assert.deepEqual(
      select({
        explicitChromeBin: null,
        enginePreference: "auto",
        cefEndpoint: fullCef,
        fullCodecSystemBin: systemChrome,
        fallbackChromiumBin: fallbackShell,
      }),
      { kind: "cef", endpoint: fullCef },
      "auto mode must allow CEF when cefEndpoint.proprietaryCodecs === true",
    );

    const onlyFallback = select({
      explicitChromeBin: null,
      enginePreference: "auto",
      cefEndpoint: null,
      fullCodecSystemBin: null,
      fallbackChromiumBin: fallbackShell,
    });
    assert.ok(
      onlyFallback && onlyFallback.bin === fallbackShell,
      "must fall back to fallbackChromiumBin when neither system full-codec nor CEF is present",
    );

    assert.equal(
      select({
        explicitChromeBin: null,
        enginePreference: "auto",
        cefEndpoint: null,
        fullCodecSystemBin: null,
        fallbackChromiumBin: null,
      }),
      null,
      "must return null when no browser backend is available",
    );
  });
});

describe("hostd cdpBrowser clean User-Agent, Sec-CH-UA Client Hints & launch args (B-BVC-02)", () => {
  test("buildCleanChromiumUserAgent strips HeadlessChrome/Headless and synthesizes clean desktop UAs on empty input", () => {
    assert.equal(
      typeof cdpMod.buildCleanChromiumUserAgent,
      "function",
      "cdpBrowser.ts must export buildCleanChromiumUserAgent()",
    );
    const cleanUa = cdpMod.buildCleanChromiumUserAgent!;

    const replaced = cleanUa(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/135.0.7049.42 Safari/537.36",
      "win32",
    );
    assert.equal(
      replaced,
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.7049.42 Safari/537.36",
    );
    assert.equal(/headless/i.test(replaced), false);

    const strippedToken = cleanUa(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Headless/135.0.0.0 Chrome/135.0.0.0 Safari/537.36",
      "darwin",
    );
    assert.equal(/headless/i.test(strippedToken), false);
    assert.match(strippedToken, /\bChrome\/135\.0\.0\.0\b/);

    for (const [plat, pattern] of [
      ["darwin", /Macintosh; Intel Mac OS X/],
      ["win32", /Windows NT 10\.0; Win64; x64/],
      ["linux", /X11; Linux x86_64/],
    ] as const) {
      const def = cleanUa("", plat);
      assert.equal(/headless/i.test(def), false, `Default ${plat} UA must contain zero Headless`);
      assert.match(def, pattern);
      assert.match(def, /\bChrome\/\d+\.\d+\.\d+\.\d+\b/);
      assert.match(def, /\bSafari\/537\.36\b/);

      const undef = cleanUa(undefined, plat);
      assert.equal(/headless/i.test(undef), false);
      assert.match(undef, pattern);
    }
  });

  test("buildChromiumClientHintsMetadata matches Chrome version across darwin/win32/linux with zero Headless brand", () => {
    assert.equal(
      typeof cdpMod.buildChromiumClientHintsMetadata,
      "function",
      "cdpBrowser.ts must export buildChromiumClientHintsMetadata()",
    );
    const buildHints = cdpMod.buildChromiumClientHintsMetadata!;

    const cases = [
      {
        ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.6998.166 Safari/537.36",
        plat: "darwin" as const,
        expectedPlatform: "macOS",
        expectedMajor: "134",
        expectedFull: "134.0.6998.166",
      },
      {
        ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.7049.42 Safari/537.36",
        plat: "win32" as const,
        expectedPlatform: "Windows",
        expectedMajor: "135",
        expectedFull: "135.0.7049.42",
      },
      {
        ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.7103.59 Safari/537.36",
        plat: "linux" as const,
        expectedPlatform: "Linux",
        expectedMajor: "136",
        expectedFull: "136.0.7103.59",
      },
    ];

    for (const c of cases) {
      const m = buildHints(c.ua, c.plat);
      assert.equal(m.platform, c.expectedPlatform);
      assert.equal(m.fullVersion, c.expectedFull);
      assert.equal(m.model, "");
      assert.equal(m.mobile, false);
      assert.equal(m.bitness, "64");
      assert.equal(m.wow64, false);
      assert.ok(m.platformVersion.length > 0);
      assert.ok(m.architecture.length > 0);

      assert.ok(
        m.brands.some((b) => b.brand === "Google Chrome" && b.version === c.expectedMajor),
        `${c.plat}: brands must include Google Chrome ${c.expectedMajor}`,
      );
      assert.ok(
        m.brands.some((b) => b.brand === "Chromium" && b.version === c.expectedMajor),
        `${c.plat}: brands must include Chromium ${c.expectedMajor}`,
      );
      assert.equal(
        m.brands.some((b) => /headless/i.test(b.brand)),
        false,
        `${c.plat}: brands must not include Headless`,
      );
      assert.ok(
        m.fullVersionList.some((b) => b.brand === "Google Chrome" && b.version === c.expectedFull),
        `${c.plat}: fullVersionList must include Google Chrome ${c.expectedFull}`,
      );
      assert.ok(
        m.fullVersionList.some((b) => b.brand === "Chromium" && b.version === c.expectedFull),
        `${c.plat}: fullVersionList must include Chromium ${c.expectedFull}`,
      );
      assert.equal(
        m.fullVersionList.some((b) => /headless/i.test(b.brand)),
        false,
        `${c.plat}: fullVersionList must not include Headless`,
      );
    }
  });

  test("buildChromiumLaunchArgs configures clean UA, autoplay policy, zh-CN lang, sandbox flags, and audio muting policy", () => {
    assert.equal(
      typeof cdpMod.buildChromiumLaunchArgs,
      "function",
      "cdpBrowser.ts must export buildChromiumLaunchArgs()",
    );
    const buildArgs = cdpMod.buildChromiumLaunchArgs!;

    const rawUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36";

    const headlessUnmuted = buildArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-rt",
      viewportW: 1440,
      viewportH: 900,
      needsNoSandbox: true,
      userAgent: rawUa,
      headed: false,
      muteAudio: false,
    });
    const uaFlag = headlessUnmuted.find((a) => a.startsWith("--user-agent="));
    assert.ok(uaFlag, "Must include --user-agent=...");
    assert.equal(/headless/i.test(uaFlag), false, "--user-agent must strip Headless");
    assert.ok(headlessUnmuted.includes("--headless=new"));
    assert.ok(headlessUnmuted.includes("--autoplay-policy=no-user-gesture-required"));
    assert.ok(headlessUnmuted.includes("--lang=zh-CN"));
    assert.ok(headlessUnmuted.includes("--user-data-dir=/tmp/hp-rt"));
    assert.ok(headlessUnmuted.includes("--window-size=1440,900"));
    assert.ok(headlessUnmuted.includes("--no-sandbox"));
    assert.ok(headlessUnmuted.includes("--disable-dev-shm-usage"));
    assert.equal(headlessUnmuted.includes("--mute-audio"), false, "muteAudio=false must omit --mute-audio");

    const headed = buildArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-rt",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: rawUa,
      headed: true,
      muteAudio: true,
    });
    assert.equal(headed.includes("--mute-audio"), false, "headed=true must omit --mute-audio");
    assert.equal(headed.some((a) => a.startsWith("--headless")), false, "headed=true must omit --headless");

    const shellArgs = buildArgs({
      isHeadlessShell: true,
      runtimeDir: "/tmp/hp-rt",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: rawUa,
      headed: false,
      muteAudio: false,
    });
    assert.equal(shellArgs.includes("--headless=new"), false, "isHeadlessShell=true must omit --headless=new");
    assert.ok(shellArgs.includes("--autoplay-policy=no-user-gesture-required"));
    assert.ok(shellArgs.includes("--lang=zh-CN"));
  });

  test("CdpSession.connect() sends Emulation.setUserAgentOverride with clean UA + userAgentMetadata + acceptLanguage strictly BEFORE Page.navigate", async () => {
    const seenCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));

    wss.on("connection", (ws: WsSocket) => {
      ws.on("message", (raw: Buffer | string) => {
        const msg = JSON.parse(String(raw)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
        seenCalls.push({ method: msg.method, params: msg.params ?? {} });

        if (msg.method === "Browser.getVersion") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                product: "Chrome/134.0.6998.166",
                userAgent:
                  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36",
              },
            }),
          );
          return;
        }
        if (msg.method === "Page.navigate") {
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
          ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
          return;
        }
        if (msg.method === "Page.getNavigationHistory") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                currentIndex: 0,
                entries: [{ id: 1, url: "https://www.bilibili.com/video/BV1GJ411x7h7", title: "Bilibili" }],
              },
            }),
          );
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          const value = expr.includes("userAgent")
            ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36"
            : "Bilibili";
          ws.send(JSON.stringify({ id: msg.id, result: { result: { type: "string", value } } }));
          return;
        }
        if (msg.method === "Page.captureScreenshot") {
          ws.send(JSON.stringify({ id: msg.id, result: { data: FAKE_JPEG_B64 } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const port = (wss.address() as AddressInfo).port;
    const session = new cdpMod.CdpSession(
      "ptl-media-test",
      "target-media-1",
      "https://www.bilibili.com/video/BV1GJ411x7h7",
    );
    try {
      await session.connect(`ws://127.0.0.1:${port}`);

      const uaIdx = seenCalls.findIndex((c) => c.method === "Emulation.setUserAgentOverride");
      const navIdx = seenCalls.findIndex((c) => c.method === "Page.navigate");

      assert.notEqual(
        uaIdx,
        -1,
        "CdpSession.connect() must call Emulation.setUserAgentOverride over CDP",
      );
      assert.notEqual(navIdx, -1, "CdpSession.connect() must call Page.navigate for non-blank initial URL");
      assert.ok(
        uaIdx < navIdx,
        `Emulation.setUserAgentOverride (index ${uaIdx}) must be sent BEFORE Page.navigate (index ${navIdx})`,
      );

      const overrideParams = seenCalls[uaIdx]!.params;
      const ua = String(overrideParams.userAgent ?? "");
      assert.equal(/headless/i.test(ua), false, "Overridden userAgent must not contain Headless");
      assert.match(ua, /\bChrome\/\d+\./, "Overridden userAgent must contain Chrome/<version>");

      const acceptLanguage = String(overrideParams.acceptLanguage ?? "");
      assert.ok(acceptLanguage.length > 0, "Emulation.setUserAgentOverride must set acceptLanguage");

      const meta = overrideParams.userAgentMetadata as ChromiumClientHintsMetadata | undefined;
      assert.ok(meta && Array.isArray(meta.brands), "Emulation.setUserAgentOverride must pass userAgentMetadata.brands");
      assert.ok(
        meta.brands.some((b) => b.brand === "Google Chrome"),
        "userAgentMetadata.brands must include Google Chrome",
      );
      assert.ok(
        meta.brands.some((b) => b.brand === "Chromium"),
        "userAgentMetadata.brands must include Chromium",
      );
      assert.equal(
        meta.brands.some((b) => /headless/i.test(b.brand)),
        false,
        "userAgentMetadata.brands must not include Headless",
      );
    } finally {
      session.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
