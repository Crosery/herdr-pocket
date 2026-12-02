/**
 * Failing-First TDD Regression Suite for Bug Report B:
 * HTML5 Video Playback (H.264/HEVC/AAC/MSE) and 80%-100% Real Website Compatibility.
 *
 * Covers:
 *   - B-BVC-01: Codec capability classification (`classifyBrowserMediaCapabilities`),
 *     full-codec Chromium discovery (`findFullCodecChromiumBinary`), codec-aware engine
 *     selection (`selectCdpBrowserBackend`), and `CdpBrowserPool.ensureSharedBrowser()`
 *     wiring (preferring full-codec System Chrome/Edge/Brave over stock codec-less CEF 158
 *     while preserving `discoverRunningCefCdpEndpoint` & `ensureSharedCefTabTarget`).
 *   - B-BVC-02: Clean non-`HeadlessChrome` User-Agent (`buildCleanChromiumUserAgent`),
 *     `Sec-CH-UA` Client Hints (`buildChromiumClientHintsMetadata`), autoplay/audio/lang
 *     launch flags (`buildChromiumLaunchArgs`), and `CdpSession.connect()` invoking
 *     `Emulation.setUserAgentOverride` before `Page.navigate`.
 *   - B-BVC-03: Pure desktop media compatibility module
 *     (`apps/desktop/src/lib/browserMediaCompat.ts`): `isProprietaryMediaUrl`,
 *     `detectUnsupportedHtml5PlayerText`, and `selectLocalAiBrowserMode`.
 *   - B-BVC-04: `AiBrowserTabPane.tsx` full-codec `hostd` routing and 1-click Native
 *     60fps OS WebView recovery (preserving `BUG-AIB-STAGE-002` protected contracts,
 *     Pocket UI primitives, and zero emojis).
 *   - B-BVC-05: macOS Native `WKWebView` HTML5 fullscreen & media playback hardening
 *     in `apps/desktop/src-tauri/src/browser.rs`.
 *   - B-BVC-06: 20-site mainstream website & video compatibility matrix contract
 *     (>= 90% overall and 100% of video/media sites resolving to full-codec engines
 *     with clean non-`HeadlessChrome` UA and valid `Sec-CH-UA` metadata).
 *
 * Paired bug ledger:
 *   `tests/bugs/browser-video-web-compat-bugs.md`
 * Paired package unit suites:
 *   `apps/hostd/test/cdp-media-compat.test.ts`
 *   `apps/desktop/test/browserMediaCompat.test.ts`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/browser-video-web-compat-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

// ---------------------------------------------------------------------------
// Self-contained Worktree-Safe Module Resolution (zero external loader flags)
// ---------------------------------------------------------------------------

function resolveMainRepoRoot(): string {
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        return existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
      }
    }
  } catch {
    // Fall back to current repo root.
  }
  return REPO_ROOT;
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();

function resolvePackageJsonWithNodeModules(relPkgDir: string): string {
  const localDir = path.resolve(REPO_ROOT, relPkgDir);
  if (existsSync(path.join(localDir, "node_modules"))) {
    return path.join(localDir, "package.json");
  }
  const mainDir = path.resolve(MAIN_REPO_ROOT, relPkgDir);
  if (existsSync(path.join(mainDir, "node_modules"))) {
    return path.join(mainDir, "package.json");
  }
  return path.join(localDir, "package.json");
}

const HOSTD_PKG_PATH = resolvePackageJsonWithNodeModules("apps/hostd");
const DESKTOP_PKG_PATH = resolvePackageJsonWithNodeModules("apps/desktop");
const HOSTD_PKG_URL = pathToFileURL(HOSTD_PKG_PATH).href;
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;

const tsRequire = createRequire(
  existsSync(path.join(path.dirname(DESKTOP_PKG_PATH), "node_modules", "typescript"))
    ? DESKTOP_PKG_PATH
    : HOSTD_PKG_PATH,
);
const ts = tsRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        for (const fallbackParent of [HOSTD_PKG_URL, DESKTOP_PKG_URL]) {
          try {
            return nextResolve(specifier, { ...context, parentURL: fallbackParent });
          } catch {
            // try next fallback root
          }
        }
      }
      throw err;
    }
  },
});

// ---------------------------------------------------------------------------
// File & AST Helpers
// ---------------------------------------------------------------------------

function repoPath(relPath: string): string {
  return path.resolve(REPO_ROOT, relPath);
}

function readRepoText(relPath: string): string {
  return readFileSync(repoPath(relPath), "utf8");
}

function extractTsClassText(source: string, fileName: string, className: string): string | null {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  let found: string | null = null;
  const visit = (node: import("typescript").Node) => {
    if (found) return;
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function extractTsMethodOrVarText(source: string, fileName: string, memberName: string): string | null {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  let found: string | null = null;
  const visit = (node: import("typescript").Node) => {
    if (found) return;
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === memberName) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === memberName) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === memberName) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function stripRustComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Preserve regular double-quoted strings so "//" inside URLs/strings is not stripped.
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += source[i]!;
          i += 1;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    // Preserve raw string literals r"..." / r#"..."#.
    if (ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let j = i + 1;
      while (j < len && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const closeSeq = `"${"#".repeat(hashes)}`;
        const end = source.indexOf(closeSeq, j + 1);
        const stop = end === -1 ? len : end + closeSeq.length;
        out += source.slice(i, stop);
        i = stop;
        continue;
      }
    }
    // Strip // line comments.
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    // Strip /* ... */ block comments (preserving newlines).
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") out += "\n";
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractRustFnBlock(source: string, fnSignatureRe: RegExp): string | null {
  const m = fnSignatureRe.exec(source);
  if (!m) return null;
  const openIdx = source.indexOf("{", m.index + m[0].length - 1);
  if (openIdx < 0) return null;
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(m.index, i + 1);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Expected Dynamic Module Contracts
// ---------------------------------------------------------------------------

interface BrowserMediaCapabilities {
  proprietaryCodecs: boolean;
  h264: boolean;
  aac: boolean;
  hevc?: boolean;
  vp9?: boolean;
  av1?: boolean;
  engine: string;
}

interface FakeCefEndpoint {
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
  endpoint?: FakeCefEndpoint;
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

interface CdpBrowserCompatModule {
  classifyBrowserMediaCapabilities?: (binOrEngine: unknown) => BrowserMediaCapabilities;
  findFullCodecChromiumBinary?: (
    platform?: NodeJS.Platform,
    env?: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  selectCdpBrowserBackend?: (input: {
    explicitChromeBin?: string | null;
    enginePreference?: string | null;
    cefEndpoint?: FakeCefEndpoint | null;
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
  discoverRunningCefCdpEndpoint?: unknown;
}

interface DesktopMediaCompatModule {
  isProprietaryMediaUrl?: (url: string | null | undefined) => boolean;
  detectUnsupportedHtml5PlayerText?: (text: string | null | undefined) => boolean;
  selectLocalAiBrowserMode?: (input: {
    cefReady: boolean;
    cefProprietaryCodecs?: boolean;
    hostdEnabled: boolean;
    hasHostdSession?: boolean;
    url?: string;
  }) => "cef" | "hostd-cdp" | "native-webview-recommended";
}

async function loadCdpBrowserModule(): Promise<CdpBrowserCompatModule> {
  const modPath = repoPath("apps/hostd/src/portal/cdpBrowser.ts");
  assert.ok(existsSync(modPath), "Expected apps/hostd/src/portal/cdpBrowser.ts to exist");
  return (await import(pathToFileURL(modPath).href)) as CdpBrowserCompatModule;
}

async function loadDesktopMediaCompatModule(): Promise<DesktopMediaCompatModule> {
  const modPath = repoPath("apps/desktop/src/lib/browserMediaCompat.ts");
  assert.ok(
    existsSync(modPath),
    "Expected pure media compatibility module apps/desktop/src/lib/browserMediaCompat.ts to exist",
  );
  return (await import(pathToFileURL(modPath).href)) as DesktopMediaCompatModule;
}

// ===========================================================================
// Suite 1: B-BVC-01 — Codec Capability Classification & Full-Codec Discovery
// ===========================================================================

describe("B-BVC-01: Codec capability classification, full-codec Chromium discovery, and codec-aware engine selection", () => {
  test("B-BVC-01a: classifyBrowserMediaCapabilities distinguishes full-codec system browsers from codec-less CEF and headless-shell", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.classifyBrowserMediaCapabilities,
      "function",
      "cdpBrowser.ts must export classifyBrowserMediaCapabilities()",
    );
    const classify = mod.classifyBrowserMediaCapabilities!;

    const fullCodecBins = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "/usr/bin/google-chrome-stable",
    ];
    for (const bin of fullCodecBins) {
      const cap = classify(bin);
      assert.equal(cap.proprietaryCodecs, true, `${bin} must have proprietaryCodecs=true`);
      assert.equal(cap.h264, true, `${bin} must support H.264`);
      assert.equal(cap.aac, true, `${bin} must support AAC`);
      assert.equal(cap.hevc, true, `${bin} must support HEVC`);
      assert.equal(cap.vp9, true, `${bin} must support VP9`);
      assert.equal(cap.av1, true, `${bin} must support AV1`);
      assert.equal(cap.engine, "system-chromium", `${bin} must classify as engine="system-chromium"`);
    }

    for (const cefRef of [
      "herdr-pocket-cef",
      "herdr-pocket-cef (158.0.6)",
      { engine: "cef", cefVersion: "158.0.6", proprietaryCodecs: false },
    ]) {
      const cap = classify(cefRef);
      assert.equal(cap.proprietaryCodecs, false, "Stock CEF 158 must classify as proprietaryCodecs=false");
      assert.equal(cap.h264, false, "Stock CEF 158 must classify as h264=false");
      assert.equal(cap.aac, false, "Stock CEF 158 must classify as aac=false");
      assert.equal(cap.engine, "cef", "CEF target must classify as engine=\"cef\"");
    }

    const fullCefCap = classify({ engine: "cef", cefVersion: "158.0.6", proprietaryCodecs: true });
    assert.equal(fullCefCap.proprietaryCodecs, true, "CEF with proprietaryCodecs=true must classify as proprietaryCodecs=true");
    assert.equal(fullCefCap.h264, true, "CEF with proprietaryCodecs=true must classify as h264=true");
    assert.equal(fullCefCap.aac, true, "CEF with proprietaryCodecs=true must classify as aac=true");
    assert.equal(fullCefCap.engine, "cef", "Full-codec CEF must keep engine=\"cef\"");

    for (const shellBin of [
      "/Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1169/chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "/home/user/.cache/ms-playwright/chromium_headless_shell-1169/chrome-mac/headless_shell",
    ]) {
      const cap = classify(shellBin);
      assert.equal(cap.proprietaryCodecs, false, `${shellBin} must classify as proprietaryCodecs=false`);
      assert.equal(cap.h264, false, `${shellBin} must classify as h264=false`);
      assert.equal(cap.aac, false, `${shellBin} must classify as aac=false`);
      assert.equal(cap.engine, "headless-shell", `${shellBin} must classify as engine="headless-shell"`);
    }
  });

  test("B-BVC-01b: findFullCodecChromiumBinary respects HERDR_POCKET_CHROME_BIN and never selects chromium_headless_shell over full-codec Chrome/Edge/Brave", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.findFullCodecChromiumBinary,
      "function",
      "cdpBrowser.ts must export findFullCodecChromiumBinary()",
    );
    const findFull = mod.findFullCodecChromiumBinary!;

    const tempRoot = mkdtempSync(joinSafe(tmpdir(), "hp-bvc-fullcodec-"));
    try {
      const overrideBin = path.join(tempRoot, "Google Chrome");
      writeFileSync(overrideBin, "#!/bin/sh\n", "utf8");

      const fromEnv = await findFull("darwin", { HERDR_POCKET_CHROME_BIN: overrideBin });
      assert.equal(
        fromEnv,
        overrideBin,
        "findFullCodecChromiumBinary must honor existing HERDR_POCKET_CHROME_BIN",
      );

      // Synthetic Windows filesystem containing BOTH full Chrome and Playwright headless-shell.
      const winPf = path.join(tempRoot, "ProgramFiles");
      const winLocal = path.join(tempRoot, "LocalAppData");
      const winChrome = path.join(winPf, "Google", "Chrome", "Application", "chrome.exe");
      const winShell = path.join(
        winLocal,
        "ms-playwright",
        "chromium_headless_shell-1999",
        "chrome-headless-shell-win64",
        "chrome-headless-shell.exe",
      );
      mkdirSync(path.dirname(winChrome), { recursive: true });
      mkdirSync(path.dirname(winShell), { recursive: true });
      writeFileSync(winChrome, "", "utf8");
      writeFileSync(winShell, "", "utf8");

      const winFound = await findFull("win32", {
        ProgramFiles: winPf,
        "ProgramFiles(x86)": path.join(tempRoot, "ProgramFiles86"),
        LOCALAPPDATA: winLocal,
        HOME: tempRoot,
        PATH: "",
      });
      assert.equal(
        winFound,
        winChrome,
        "findFullCodecChromiumBinary must select full-codec system Chrome over chromium_headless_shell",
      );
      assert.equal(
        /headless[_-]?shell/i.test(winFound ?? ""),
        false,
        "findFullCodecChromiumBinary must never return chrome-headless-shell",
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("B-BVC-01c: selectCdpBrowserBackend selects full-codec System Chrome over codec-less CEF in auto mode, honoring cef preference and fallbacks", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.selectCdpBrowserBackend,
      "function",
      "cdpBrowser.ts must export selectCdpBrowserBackend()",
    );
    const selectBackend = mod.selectCdpBrowserBackend!;

    const stockCef: FakeCefEndpoint = {
      wsEndpoint: "ws://127.0.0.1:59991/devtools/browser/cef-stock",
      host: "127.0.0.1:59991",
      controlPort: 59990,
      cdpPort: 59991,
      token: "test-placeholder-token",
      profileDir: "/tmp/cef-profile",
      cefVersion: "158.0.6",
      proprietaryCodecs: false,
    };
    const fullCodecCef: FakeCefEndpoint = {
      ...stockCef,
      wsEndpoint: "ws://127.0.0.1:59992/devtools/browser/cef-full",
      proprietaryCodecs: true,
    };
    const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const shellFallback = "/Users/dev/Library/Caches/ms-playwright/chromium_headless_shell-1169/chrome-headless-shell";

    // 1. Auto mode (default) + full-codec system Chrome + codec-less stock CEF -> MUST pick system Chrome!
    const autoPicked = selectBackend({
      explicitChromeBin: null,
      enginePreference: "auto",
      cefEndpoint: stockCef,
      fullCodecSystemBin: systemChrome,
      fallbackChromiumBin: shellFallback,
    });
    assert.deepEqual(
      autoPicked,
      { kind: "system", bin: systemChrome },
      "Auto mode must select full-codec System Chrome over codec-less stock CEF 158",
    );

    // 2. Omitted enginePreference defaults to auto -> picks system Chrome.
    const defaultPicked = selectBackend({
      cefEndpoint: stockCef,
      fullCodecSystemBin: systemChrome,
    });
    assert.deepEqual(
      defaultPicked,
      { kind: "system", bin: systemChrome },
      "Default enginePreference must behave as auto and pick full-codec System Chrome",
    );

    // 3. Explicit enginePreference === "cef" -> honors CEF when running.
    const forcedCef = selectBackend({
      explicitChromeBin: null,
      enginePreference: "cef",
      cefEndpoint: stockCef,
      fullCodecSystemBin: systemChrome,
      fallbackChromiumBin: shellFallback,
    });
    assert.deepEqual(
      forcedCef,
      { kind: "cef", endpoint: stockCef },
      "Explicit enginePreference=\"cef\" must select running CEF endpoint",
    );

    // 4. No full-codec system Chrome available -> falls back cleanly to CEF.
    const cefFallback = selectBackend({
      explicitChromeBin: null,
      enginePreference: "auto",
      cefEndpoint: stockCef,
      fullCodecSystemBin: null,
      fallbackChromiumBin: shellFallback,
    });
    assert.deepEqual(
      cefFallback,
      { kind: "cef", endpoint: stockCef },
      "When no full-codec system Chrome exists, auto mode must fall back cleanly to CEF",
    );

    // 5. Full-codec CEF (proprietaryCodecs === true) -> allowed in auto mode.
    const proCef = selectBackend({
      explicitChromeBin: null,
      enginePreference: "auto",
      cefEndpoint: fullCodecCef,
      fullCodecSystemBin: systemChrome,
      fallbackChromiumBin: shellFallback,
    });
    assert.deepEqual(
      proCef,
      { kind: "cef", endpoint: fullCodecCef },
      "Auto mode must allow CEF when cefEndpoint.proprietaryCodecs === true",
    );
  });

  test("B-BVC-01d: CdpBrowserPool.ensureSharedBrowser calls selectCdpBrowserBackend and preserves discoverRunningCefCdpEndpoint & ensureSharedCefTabTarget", () => {
    const src = readRepoText("apps/hostd/src/portal/cdpBrowser.ts");
    const poolClass = extractTsClassText(src, "cdpBrowser.ts", "CdpBrowserPool");
    assert.ok(poolClass, "cdpBrowser.ts must define CdpBrowserPool");

    const ensureMethod = extractTsMethodOrVarText(poolClass, "cdpBrowser.ts", "ensureSharedBrowser");
    assert.ok(ensureMethod, "CdpBrowserPool must define ensureSharedBrowser()");

    assert.match(
      ensureMethod,
      /\bselectCdpBrowserBackend\s*\(/,
      "CdpBrowserPool.ensureSharedBrowser() must delegate engine choice to selectCdpBrowserBackend() instead of blindly attaching codec-less CEF",
    );
    assert.match(
      ensureMethod,
      /\bfindFullCodecChromiumBinary\s*\(/,
      "CdpBrowserPool.ensureSharedBrowser() must probe full-codec system Chromium via findFullCodecChromiumBinary()",
    );

    // Protected-test compatibility: keep existing CEF bridge helpers intact.
    assert.match(
      src,
      /export\s+async\s+function\s+discoverRunningCefCdpEndpoint\b/,
      "cdpBrowser.ts must preserve discoverRunningCefCdpEndpoint (required by browserPlugin.test.ts)",
    );
    assert.match(
      poolClass,
      /\bensureSharedCefTabTarget\s*\(/,
      "CdpBrowserPool must preserve ensureSharedCefTabTarget (required by browserPlugin.test.ts)",
    );
  });
});

// ===========================================================================
// Suite 2: B-BVC-02 — Clean UA, Sec-CH-UA Client Hints, Autoplay/Audio Flags
// ===========================================================================

describe("B-BVC-02: Clean non-HeadlessChrome UA, Sec-CH-UA Client Hints, launch args, and CdpSession.connect override", () => {
  test("B-BVC-02a: buildCleanChromiumUserAgent strips HeadlessChrome/Headless across darwin/win32/linux including empty input", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.buildCleanChromiumUserAgent,
      "function",
      "cdpBrowser.ts must export buildCleanChromiumUserAgent()",
    );
    const buildUa = mod.buildCleanChromiumUserAgent!;

    const macRaw =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36";
    const macClean = buildUa(macRaw, "darwin");
    assert.equal(/headless/i.test(macClean), false, "Cleaned macOS UA must not contain Headless");
    assert.match(macClean, /\bChrome\/134\.0\.6998\.166\b/, "Cleaned UA must preserve Chrome version");

    const strayHeadless = buildUa(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Headless/133.0.0.0 Chrome/133.0.0.0 Safari/537.36",
      "linux",
    );
    assert.equal(/headless/i.test(strayHeadless), false, "Cleaned Linux UA must strip Headless/ token");
    assert.match(strayHeadless, /\bChrome\/133\.0\.0\.0\b/);

    for (const [plat, expectedPlatformToken] of [
      ["darwin", /Macintosh|Mac OS X/],
      ["win32", /Windows NT/],
      ["linux", /Linux/],
    ] as const) {
      for (const emptyInput of ["", undefined, null]) {
        const fallbackUa = buildUa(emptyInput, plat);
        assert.equal(/headless/i.test(fallbackUa), false, `Fallback ${plat} UA must not contain Headless`);
        assert.match(fallbackUa, /\bChrome\/\d+\./, `Fallback ${plat} UA must include Chrome/<ver>`);
        assert.match(fallbackUa, expectedPlatformToken, `Fallback ${plat} UA must reflect ${plat}`);
      }
    }
  });

  test("B-BVC-02b: buildChromiumClientHintsMetadata builds valid Sec-CH-UA metadata with zero Headless brand", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.buildChromiumClientHintsMetadata,
      "function",
      "cdpBrowser.ts must export buildChromiumClientHintsMetadata()",
    );
    const buildHints = mod.buildChromiumClientHintsMetadata!;

    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.6998.166 Safari/537.36";
    const meta = buildHints(ua, "darwin");

    assert.ok(Array.isArray(meta.brands) && meta.brands.length >= 2, "brands must have >= 2 entries");
    assert.ok(
      meta.brands.some((b) => b.brand === "Google Chrome" && b.version === "134"),
      "brands must include Google Chrome with matching major version 134",
    );
    assert.ok(
      meta.brands.some((b) => b.brand === "Chromium" && b.version === "134"),
      "brands must include Chromium with matching major version 134",
    );
    assert.equal(
      meta.brands.some((b) => /headless/i.test(b.brand)),
      false,
      "brands must never include any Headless brand",
    );
    assert.ok(
      Array.isArray(meta.fullVersionList) &&
        meta.fullVersionList.some((b) => b.brand === "Google Chrome" && b.version === "134.0.6998.166"),
      "fullVersionList must include Google Chrome with matching fullVersion",
    );
    assert.equal(
      meta.fullVersionList.some((b) => /headless/i.test(b.brand)),
      false,
      "fullVersionList must never include any Headless brand",
    );
    assert.equal(meta.fullVersion, "134.0.6998.166");
    assert.equal(meta.platform, "macOS");
    assert.ok(typeof meta.platformVersion === "string" && meta.platformVersion.length > 0);
    assert.ok(typeof meta.architecture === "string" && meta.architecture.length > 0);
    assert.equal(meta.model, "");
    assert.equal(meta.mobile, false);
    assert.equal(meta.bitness, "64");
    assert.equal(meta.wow64, false);
  });

  test("B-BVC-02c: buildChromiumLaunchArgs sets clean --user-agent, autoplay, zh-CN lang, and conditional --mute-audio", async () => {
    const mod = await loadCdpBrowserModule();
    assert.equal(
      typeof mod.buildChromiumLaunchArgs,
      "function",
      "cdpBrowser.ts must export buildChromiumLaunchArgs()",
    );
    const buildArgs = mod.buildChromiumLaunchArgs!;

    const rawHeadlessUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36";

    const unmutedHeadlessArgs = buildArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-runtime",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: rawHeadlessUa,
      headed: false,
      muteAudio: false,
    });
    const uaFlag = unmutedHeadlessArgs.find((a) => a.startsWith("--user-agent="));
    assert.ok(uaFlag, "buildChromiumLaunchArgs must include --user-agent=...");
    assert.equal(/headless/i.test(uaFlag), false, "--user-agent flag must not contain Headless");
    assert.ok(
      unmutedHeadlessArgs.includes("--autoplay-policy=no-user-gesture-required"),
      "buildChromiumLaunchArgs must include --autoplay-policy=no-user-gesture-required",
    );
    assert.ok(
      unmutedHeadlessArgs.includes("--lang=zh-CN"),
      "buildChromiumLaunchArgs must include --lang=zh-CN",
    );
    assert.equal(
      unmutedHeadlessArgs.includes("--mute-audio"),
      false,
      "buildChromiumLaunchArgs must omit --mute-audio when muteAudio=false",
    );

    const headedArgs = buildArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-runtime",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: rawHeadlessUa,
      headed: true,
      muteAudio: true,
    });
    assert.equal(
      headedArgs.includes("--mute-audio"),
      false,
      "buildChromiumLaunchArgs must omit --mute-audio when headed=true",
    );
    assert.equal(
      headedArgs.some((a) => a.startsWith("--headless")),
      false,
      "buildChromiumLaunchArgs must omit --headless when headed=true",
    );
  });

  test("B-BVC-02d: CdpSession.connect invokes Emulation.setUserAgentOverride with userAgent + userAgentMetadata + acceptLanguage before Page.navigate", () => {
    const src = readRepoText("apps/hostd/src/portal/cdpBrowser.ts");
    const sessionClass = extractTsClassText(src, "cdpBrowser.ts", "CdpSession");
    assert.ok(sessionClass, "cdpBrowser.ts must define CdpSession");

    const connectMethod = extractTsMethodOrVarText(sessionClass, "cdpBrowser.ts", "connect");
    assert.ok(connectMethod, "CdpSession must define connect()");

    const uaOverrideIdx = connectMethod.indexOf("Emulation.setUserAgentOverride");
    const navigateIdx = connectMethod.indexOf("Page.navigate");
    assert.ok(
      uaOverrideIdx !== -1,
      "CdpSession.connect() must invoke Emulation.setUserAgentOverride",
    );
    assert.ok(navigateIdx !== -1, "CdpSession.connect() must invoke Page.navigate");
    assert.ok(
      uaOverrideIdx < navigateIdx,
      "CdpSession.connect() must invoke Emulation.setUserAgentOverride BEFORE Page.navigate",
    );

    const overrideWindow = connectMethod.slice(uaOverrideIdx, Math.min(navigateIdx, uaOverrideIdx + 700));
    assert.match(overrideWindow, /\buserAgent\b/, "Emulation.setUserAgentOverride must pass userAgent");
    assert.match(
      overrideWindow,
      /\buserAgentMetadata\b/,
      "Emulation.setUserAgentOverride must pass userAgentMetadata",
    );
    assert.match(
      overrideWindow,
      /\bacceptLanguage\b/,
      "Emulation.setUserAgentOverride must pass acceptLanguage",
    );

    const poolClass = extractTsClassText(src, "cdpBrowser.ts", "CdpBrowserPool");
    assert.ok(poolClass, "cdpBrowser.ts must define CdpBrowserPool");
    const ensureMethod = extractTsMethodOrVarText(poolClass, "cdpBrowser.ts", "ensureSharedBrowser");
    assert.ok(ensureMethod, "CdpBrowserPool must define ensureSharedBrowser()");
    assert.match(
      ensureMethod,
      /\bbuildChromiumLaunchArgs\s*\(/,
      "CdpBrowserPool.ensureSharedBrowser() must construct launch arguments via buildChromiumLaunchArgs()",
    );
  });
});

// ===========================================================================
// Suite 3: B-BVC-03 — Desktop Media Compatibility Policy Module
// ===========================================================================

describe("B-BVC-03: Desktop pure media compatibility module (apps/desktop/src/lib/browserMediaCompat.ts)", () => {
  test("B-BVC-03a: isProprietaryMediaUrl matches mainstream video/media sites & direct streams and rejects plain docs", async () => {
    const mod = await loadDesktopMediaCompatModule();
    assert.equal(
      typeof mod.isProprietaryMediaUrl,
      "function",
      "browserMediaCompat.ts must export isProprietaryMediaUrl()",
    );
    const isMedia = mod.isProprietaryMediaUrl!;

    const mediaUrls = [
      "https://www.bilibili.com/video/BV1GJ411x7h7",
      "https://b23.tv/abc123",
      "https://www.douyin.com/video/7000000000000000000",
      "https://www.xiaohongshu.com/explore",
      "https://weibo.com/tv/show/1034:4900000000000000",
      "https://v.qq.com/x/cover/mzc00200sample.html",
      "https://www.iqiyi.com/v_sample.html",
      "https://v.youku.com/v_show/id_sample.html",
      "https://x.com/i/status/1234567890",
      "https://twitter.com/i/status/1234567890",
      "https://www.twitch.tv/directory",
      "https://vimeo.com/76979871",
      "https://www.w3schools.com/html/mov_bbb.mp4",
      "https://cdn.example.com/live/master.m3u8?token=sample",
      "https://media.example.com/demo/clip.mov#t=10",
    ];
    for (const u of mediaUrls) {
      assert.equal(isMedia(u), true, `Expected isProprietaryMediaUrl(${u}) === true`);
    }

    const nonMediaUrls = [
      "https://github.com/",
      "https://developer.mozilla.org/en-US/docs/Web/HTML",
      "https://example.com/",
      "https://example.com/docs/mp4-format",
      "https://notbilibili.com/video/1",
      "about:blank",
      "",
      null,
      undefined,
    ];
    for (const u of nonMediaUrls) {
      assert.equal(isMedia(u), false, `Expected isProprietaryMediaUrl(${String(u)}) === false`);
    }
  });

  test("B-BVC-03b: detectUnsupportedHtml5PlayerText catches Bilibili and English HTML5 player failure banners", async () => {
    const mod = await loadDesktopMediaCompatModule();
    assert.equal(
      typeof mod.detectUnsupportedHtml5PlayerText,
      "function",
      "browserMediaCompat.ts must export detectUnsupportedHtml5PlayerText()",
    );
    const detect = mod.detectUnsupportedHtml5PlayerText!;

    const failingSamples = [
      "您当前的浏览器不支持 HTML5 播放器 请更换浏览器再试试哦~",
      "当前浏览器不支持HTML5",
      "Your browser does not support HTML5 video playback.",
      "The video format or MIME type is not supported.",
    ];
    for (const sample of failingSamples) {
      assert.equal(detect(sample), true, `Expected detectUnsupportedHtml5PlayerText(${JSON.stringify(sample)}) === true`);
    }

    const normalSamples = [
      "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili 1080P 高清",
      "HTML5 Video Player — Playing 01:24 / 10:00",
      "",
      null,
      undefined,
    ];
    for (const sample of normalSamples) {
      assert.equal(detect(sample), false, `Expected detectUnsupportedHtml5PlayerText(${JSON.stringify(sample)}) === false`);
    }
  });

  test("B-BVC-03c: selectLocalAiBrowserMode routes away from codec-less CEF to hostd-cdp or native-webview-recommended", async () => {
    const mod = await loadDesktopMediaCompatModule();
    assert.equal(
      typeof mod.selectLocalAiBrowserMode,
      "function",
      "browserMediaCompat.ts must export selectLocalAiBrowserMode()",
    );
    const selectMode = mod.selectLocalAiBrowserMode!;

    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: true,
        hasHostdSession: false,
        url: "https://www.bilibili.com/video/BV1GJ411x7h7",
      }),
      "hostd-cdp",
      "Codec-less CEF + hostdEnabled=true must prefer hostd-cdp",
    );

    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: false,
        hasHostdSession: true,
        url: "https://github.com/",
      }),
      "hostd-cdp",
      "Codec-less CEF + hasHostdSession=true must prefer hostd-cdp",
    );

    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: false,
        hasHostdSession: false,
        url: "https://www.bilibili.com/video/BV1GJ411x7h7",
      }),
      "native-webview-recommended",
      "Codec-less CEF + hostdEnabled=false on a proprietary media URL must return native-webview-recommended",
    );

    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: true,
        hostdEnabled: true,
        hasHostdSession: false,
        url: "https://www.bilibili.com/video/BV1GJ411x7h7",
      }),
      "cef",
      "Full-codec CEF (cefProprietaryCodecs=true) must allow cef mode",
    );
  });
});

// ===========================================================================
// Suite 4: B-BVC-04 — AiBrowserTabPane Full-Codec Routing & 1-Click Recovery
// ===========================================================================

describe("B-BVC-04: AiBrowserTabPane.tsx full-codec routing and 1-click Native 60fps OS WebView recovery", () => {
  test("B-BVC-04: AiBrowserTabPane uses browserMediaCompat for routing & inline 1-click Native 60fps recovery while preserving protected contracts", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const hubSrc = readRepoText("apps/desktop/src/components/BrowserSpacesHub.tsx");

    // 1. Imports all three pure helpers from browserMediaCompat.
    assert.match(
      aibSrc,
      /from\s+["']\.\.\/lib\/browserMediaCompat["']/,
      "AiBrowserTabPane.tsx must import from ../lib/browserMediaCompat",
    );
    assert.match(
      aibSrc,
      /\bselectLocalAiBrowserMode\s*\(/,
      "AiBrowserTabPane.tsx must invoke selectLocalAiBrowserMode() for local navigation routing",
    );
    assert.match(
      aibSrc,
      /\bisProprietaryMediaUrl\s*\(/,
      "AiBrowserTabPane.tsx must invoke isProprietaryMediaUrl() to detect video/media sites on codec-less CEF",
    );
    assert.match(
      aibSrc,
      /\bdetectUnsupportedHtml5PlayerText\s*\(/,
      "AiBrowserTabPane.tsx must invoke detectUnsupportedHtml5PlayerText() to detect HTML5 player failure banners",
    );

    // 2. navigateToUrl routes via selectLocalAiBrowserMode instead of blindly trapping local tabs in codec-less CEF.
    const navFn = extractTsMethodOrVarText(aibSrc, "AiBrowserTabPane.tsx", "navigateToUrl");
    assert.ok(navFn, "AiBrowserTabPane.tsx must define navigateToUrl");
    assert.match(
      navFn,
      /\bselectLocalAiBrowserMode\s*\(/,
      "navigateToUrl must consult selectLocalAiBrowserMode() so local navigation routes via hostd browser.act when CEF lacks proprietary codecs",
    );

    // 3. 1-click Native 60fps recovery action using Pocket UI primitives & zero emojis.
    assert.match(
      aibSrc,
      /\bopenNativeBrowserSpaceTab\s*\(/,
      "AiBrowserTabPane.tsx must wire openNativeBrowserSpaceTab() for Native 60fps WebView recovery",
    );
    assert.match(
      aibSrc,
      /\bcreateUserBrowserSpace\s*\(/,
      "AiBrowserTabPane.tsx must wire createUserBrowserSpace() for Native 60fps WebView recovery",
    );
    assert.match(
      aibSrc,
      /<PocketButton\b[\s\S]{0,600}?(?:原生|60fps|WebView|HTML5|视频)[\s\S]{0,200}?<\/PocketButton>/,
      "AiBrowserTabPane.tsx must provide an inline PocketButton 1-click Native 60fps OS WebView recovery action on media/unsupported CEF pages",
    );
    assert.equal(EMOJI_RE.test(aibSrc), false, "AiBrowserTabPane.tsx must contain zero emojis");

    // 4. Preserve BUG-AIB-STAGE-002 protected-test contracts.
    assert.match(
      hubSrc,
      /\bcefEngineStatus\b[\s\S]{0,600}\bcefEngineStart\b|\bensureLocalCefRunning\b/,
      "BrowserSpacesHub.tsx must retain cefEngineStatus / cefEngineStart (BUG-AIB-STAGE-002)",
    );
    assert.equal(
      /cefTab\s*\|\|\s*\(\s*!isAiAssociated\s*&&\s*!portalItem\s*\)/.test(aibSrc),
      false,
      "AiBrowserTabPane.tsx must NOT reintroduce cefTab || (!isAiAssociated && !portalItem) (BUG-AIB-STAGE-002)",
    );
  });
});

// ===========================================================================
// Suite 5: B-BVC-05 — macOS Native WKWebView Media & HTML5 Fullscreen Hardening
// ===========================================================================

describe("B-BVC-05: macOS Native WKWebView HTML5 fullscreen & media playback hardening", () => {
  test("B-BVC-05: apps/desktop/src-tauri/src/browser.rs configures WKPreferences fullscreen, AirPlay, and media autoplay when opening a panel", () => {
    const rawRust = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const rustCode = stripRustComments(rawRust);

    assert.match(
      rustCode,
      /\bsetElementFullscreenEnabled\s*\(\s*true\s*\)/,
      "browser.rs must configure WKPreferences::setElementFullscreenEnabled(true) for HTML5 fullscreen video on macOS",
    );
    assert.match(
      rustCode,
      /\bsetAllowsAirPlayForMediaPlayback\s*\(\s*true\s*\)/,
      "browser.rs must configure WKWebViewConfiguration::setAllowsAirPlayForMediaPlayback(true) on macOS",
    );
    assert.match(
      rustCode,
      /\bsetMediaTypesRequiringUserActionForPlayback\s*\(/,
      "browser.rs must configure WKWebViewConfiguration::setMediaTypesRequiringUserActionForPlayback(...) on macOS",
    );

    const openFn = extractRustFnBlock(rustCode, /\bfn\s+open\s*\(/);
    assert.ok(openFn, "browser.rs must define fn open(...)");
    const hasAllThree = (block: string): boolean =>
      /\bsetElementFullscreenEnabled\s*\(\s*true\s*\)/.test(block) &&
      /\bsetAllowsAirPlayForMediaPlayback\s*\(\s*true\s*\)/.test(block) &&
      /\bsetMediaTypesRequiringUserActionForPlayback\s*\(/.test(block);

    if (!hasAllThree(openFn)) {
      // Collect every function body in browser.rs and check 1-hop or 2-hop reachability from fn open(...).
      const fnBodies = new Map<string, string[]>();
      const fnNameRe = /\bfn\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = fnNameRe.exec(rustCode)) !== null) {
        const name = match[1]!;
        if (name === "open") continue;
        const body = extractRustFnBlock(rustCode.slice(match.index), /\bfn\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
        if (!body) continue;
        const list = fnBodies.get(name) ?? [];
        list.push(body);
        fnBodies.set(name, list);
      }

      const mediaHelperNames = new Set<string>();
      for (const [name, bodies] of fnBodies) {
        if (bodies.some((b) => hasAllThree(b))) {
          mediaHelperNames.add(name);
        }
      }

      const callsAny = (callerBody: string, targets: Set<string>): boolean => {
        for (const t of targets) {
          if (new RegExp(`\\b${t}\\s*\\(`).test(callerBody)) return true;
        }
        return false;
      };

      let reachable = callsAny(openFn, mediaHelperNames);
      if (!reachable && mediaHelperNames.size > 0) {
        // Check 2-hop wrappers (e.g. open -> configure_media -> mac_media::configure).
        const wrappers = new Set<string>();
        for (const [name, bodies] of fnBodies) {
          if (bodies.some((b) => callsAny(b, mediaHelperNames))) {
            wrappers.add(name);
          }
        }
        reachable = callsAny(openFn, wrappers);
      }

      assert.ok(
        reachable,
        "browser.rs fn open(...) must configure macOS WKWebView fullscreen/AirPlay/autoplay inline or invoke a helper that configures all three",
      );
    }
  });
});

// ===========================================================================
// Suite 6: B-BVC-06 — 20-Site Mainstream Website & Video Compatibility Matrix
// ===========================================================================

interface CompatSiteEntry {
  name: string;
  url: string;
  category: "media" | "video" | "web";
  expectProprietaryMedia?: boolean;
}

const MAINSTREAM_20_SITES: readonly CompatSiteEntry[] = [
  { name: "Bilibili Video", url: "https://www.bilibili.com/video/BV1GJ411x7h7", category: "media", expectProprietaryMedia: true },
  { name: "Bilibili Home", url: "https://www.bilibili.com/", category: "media", expectProprietaryMedia: true },
  { name: "Douyin", url: "https://www.douyin.com/", category: "media", expectProprietaryMedia: true },
  { name: "Xiaohongshu", url: "https://www.xiaohongshu.com/explore", category: "media", expectProprietaryMedia: true },
  { name: "Weibo", url: "https://weibo.com/", category: "media", expectProprietaryMedia: true },
  { name: "W3Schools MP4", url: "https://www.w3schools.com/html/mov_bbb.mp4", category: "media", expectProprietaryMedia: true },
  { name: "GitHub", url: "https://github.com/", category: "web", expectProprietaryMedia: false },
  { name: "MDN", url: "https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API", category: "web", expectProprietaryMedia: false },
  { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/HTML5_video", category: "web", expectProprietaryMedia: false },
  { name: "Baidu", url: "https://www.baidu.com/", category: "web", expectProprietaryMedia: false },
  { name: "Bing", url: "https://www.bing.com/", category: "web", expectProprietaryMedia: false },
  { name: "Juejin", url: "https://juejin.cn/", category: "web", expectProprietaryMedia: false },
  { name: "Zhihu", url: "https://www.zhihu.com/", category: "web", expectProprietaryMedia: false },
  { name: "Cloudflare Docs", url: "https://developers.cloudflare.com/", category: "web", expectProprietaryMedia: false },
  { name: "React Docs", url: "https://react.dev/", category: "web", expectProprietaryMedia: false },
  { name: "CSDN", url: "https://www.csdn.net/", category: "web", expectProprietaryMedia: false },
  { name: "Apple CN", url: "https://www.apple.com.cn/", category: "web", expectProprietaryMedia: false },
  { name: "NPM", url: "https://www.npmjs.com/", category: "web", expectProprietaryMedia: false },
  { name: "V2EX", url: "https://www.v2ex.com/", category: "web", expectProprietaryMedia: false },
  { name: "YouTube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", category: "video" },
];

describe("B-BVC-06: 20-site mainstream website & HTML5 video compatibility matrix contract", () => {
  test("B-BVC-06: >= 90% of all 20 mainstream sites and 100% of video/media sites map to a full-codec engine with clean UA & Sec-CH-UA metadata", async () => {
    assert.equal(MAINSTREAM_20_SITES.length, 20, "Mainstream compatibility catalog must contain exactly 20 sites");

    const cdpMod = await loadCdpBrowserModule();
    const desktopMod = await loadDesktopMediaCompatModule();

    assert.equal(typeof cdpMod.selectCdpBrowserBackend, "function", "selectCdpBrowserBackend must be exported");
    assert.equal(typeof cdpMod.classifyBrowserMediaCapabilities, "function", "classifyBrowserMediaCapabilities must be exported");
    assert.equal(typeof cdpMod.buildCleanChromiumUserAgent, "function", "buildCleanChromiumUserAgent must be exported");
    assert.equal(typeof cdpMod.buildChromiumClientHintsMetadata, "function", "buildChromiumClientHintsMetadata must be exported");
    assert.equal(typeof desktopMod.isProprietaryMediaUrl, "function", "isProprietaryMediaUrl must be exported");
    assert.equal(typeof desktopMod.selectLocalAiBrowserMode, "function", "selectLocalAiBrowserMode must be exported");

    const stockCef: FakeCefEndpoint = {
      wsEndpoint: "ws://127.0.0.1:59991/devtools/browser/cef-stock",
      host: "127.0.0.1:59991",
      controlPort: 59990,
      cdpPort: 59991,
      token: "test-placeholder-token",
      profileDir: "/tmp/cef-profile",
      cefVersion: "158.0.6",
      proprietaryCodecs: false,
    };
    const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const rawHeadlessUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.166 Safari/537.36";

    let compatibleCount = 0;
    let videoMediaTotal = 0;
    let videoMediaCompatible = 0;

    for (const site of MAINSTREAM_20_SITES) {
      const isVideoOrMedia = site.category === "media" || site.category === "video";
      if (isVideoOrMedia) videoMediaTotal += 1;

      if (site.expectProprietaryMedia !== undefined) {
        assert.equal(
          desktopMod.isProprietaryMediaUrl!(site.url),
          site.expectProprietaryMedia,
          `${site.name} (${site.url}) proprietary-media classification mismatch`,
        );
      }

      // Desktop local AI browser routing when hostd is enabled + stock codec-less CEF is installed:
      const localMode = desktopMod.selectLocalAiBrowserMode!({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: true,
        hasHostdSession: false,
        url: site.url,
      });
      assert.equal(
        localMode,
        "hostd-cdp",
        `${site.name}: desktop must route through hostd-cdp when local CEF lacks proprietary codecs`,
      );

      // When hostd is off, proprietary media sites must recommend Native 60fps WebView instead of codec-less CEF:
      if (site.category === "media") {
        const noHostdMode = desktopMod.selectLocalAiBrowserMode!({
          cefReady: true,
          cefProprietaryCodecs: false,
          hostdEnabled: false,
          hasHostdSession: false,
          url: site.url,
        });
        assert.equal(
          noHostdMode,
          "native-webview-recommended",
          `${site.name}: when hostd is disabled, media site must recommend Native 60fps WebView`,
        );
      }

      // Hostd backend selection + codec capability verification:
      const selected = cdpMod.selectCdpBrowserBackend!({
        explicitChromeBin: null,
        enginePreference: "auto",
        cefEndpoint: stockCef,
        fullCodecSystemBin: systemChrome,
        fallbackChromiumBin: null,
      });
      assert.ok(selected && selected.kind === "system" && selected.bin, `${site.name}: must select full-codec system Chrome`);

      const caps = cdpMod.classifyBrowserMediaCapabilities!(selected.bin);
      const cleanUa = cdpMod.buildCleanChromiumUserAgent!(rawHeadlessUa, "darwin");
      const hints = cdpMod.buildChromiumClientHintsMetadata!(cleanUa, "darwin");

      const hasFullCodecs = Boolean(
        caps.proprietaryCodecs && caps.h264 && caps.aac && caps.hevc && caps.vp9 && caps.av1,
      );
      const hasCleanUa = !/headless/i.test(cleanUa) && /\bChrome\/\d+\./.test(cleanUa);
      const hasValidHints =
        Array.isArray(hints.brands) &&
        hints.brands.some((b) => b.brand === "Google Chrome") &&
        hints.brands.some((b) => b.brand === "Chromium") &&
        !hints.brands.some((b) => /headless/i.test(b.brand));

      if (hasFullCodecs && hasCleanUa && hasValidHints) {
        compatibleCount += 1;
        if (isVideoOrMedia) videoMediaCompatible += 1;
      }
    }

    assert.ok(
      compatibleCount / MAINSTREAM_20_SITES.length >= 0.9,
      `Expected >= 90% of 20 mainstream sites to be fully compatible, got ${compatibleCount}/${MAINSTREAM_20_SITES.length}`,
    );
    assert.equal(
      videoMediaCompatible,
      videoMediaTotal,
      `Expected 100% of video/media sites (${videoMediaTotal}) to resolve to a full-codec engine, got ${videoMediaCompatible}/${videoMediaTotal}`,
    );
  });
});

function joinSafe(base: string, prefix: string): string {
  return path.join(base, prefix);
}
