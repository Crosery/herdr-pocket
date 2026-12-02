/**
 * Failing-First TDD Regression Suite for AI Browser Stage Geometry, Cursor Policy,
 * CDP/CEF Feature Parity, and Browser Diagnostic Scenario Repro Telemetry.
 *
 * Covers:
 *   - BUG-AIB-STAGE-001 & 002: Full-bleed stage geometry, zero `clip.scale < 1` CDP
 *     Emulation corruption, screenshot queue serialization, explicit viewport immutability,
 *     local resolution caps removal, and CEF-first attachment lifecycle.
 *   - BUG-AIB-CURSOR-001: Zero stuck idle fake cursor (`|| !hovering`), zero double cursor
 *     with `.aib-ghost-pointer`, dynamic remote hover CSS cursor, and hostd cursor overlay
 *     cleanup on `finish` / `takeover` / human click auto-takeover.
 *   - BUG-AIB-PARITY-001: Shared `portalStageCoords.ts` bidirectional coordinate transforms,
 *     CDP element-grab & pin inverse mapping + scroll/hover tracking + real grab PNG capture,
 *     CEF `cefTabEval` / `cefTabSetZoom` across engine/Tauri/bridge, CEF frozen backdrop +
 *     docked Find bar + centered viewport presets, CDP zoom-out (<100%) + preset reset to
 *     "default" + color-scheme reload persistence + Find clear-on-close, and `ShellWork`
 *     `active` prop forwarding.
 *   - BUG-AIB-DIAG-001: `browserDiagTelemetry.ts` runtime geometry/cursor/thumb/tool
 *     anomaly detection, structured Chinese scenario repro timeline with strict secret
 *     redaction, and 1-click "复制场景复现报告" integration in browser `⋯` menus.
 *
 * Paired contract & bug ledger:
 *   `tests/bugs/ai-browser-stage-cursor-parity-bugs.md`
 * Paired hostd runtime CDP tests:
 *   `apps/hostd/test/cdp-capture-serialization.test.ts`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Self-contained Desktop Module Loader (works from repo root & clean worktrees)
// ---------------------------------------------------------------------------

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(REPO_ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // Fall back to local package.json path.
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-aib-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-aib-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-aib-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-aib-stub:asset", shortCircuit: true };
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
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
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

    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-aib-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-aib-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-aib-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-aib-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-aib-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export default {};",
      };
    }

    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const sourceText = readFileSync(fsPath, "utf8");
          const out = ts.transpileModule(sourceText, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }

    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// File Helpers
// ---------------------------------------------------------------------------

function repoPath(relPath: string): string {
  return path.resolve(REPO_ROOT, relPath);
}

function readRepoText(relPath: string): string {
  return readFileSync(repoPath(relPath), "utf8");
}

function readOptionalRepoText(relPath: string): string {
  const full = repoPath(relPath);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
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
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === memberName) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// ===========================================================================
// Suite 1: BUG-AIB-STAGE-001 & 002 — Full-Bleed Stage, Zero clip.scale
//          Corruption & CEF-First Lifecycle
// ===========================================================================

describe("BUG-AIB-STAGE-001 & 002: Full-bleed stage geometry, zero clip.scale corruption, and CEF-first attachment", () => {
  test("BUG-AIB-STAGE-001a: cdpBrowser.ts serializes screenshots, never sends clip.scale < 1, and preserves explicit viewportW/H in screencastFrame", () => {
    const cdpSrc = readRepoText("apps/hostd/src/portal/cdpBrowser.ts");
    const cdpSessionBlock = extractTsClassText(cdpSrc, "cdpBrowser.ts", "CdpSession");
    assert.ok(cdpSessionBlock, "cdpBrowser.ts must export class CdpSession");

    // 1. captureThumbnail must never compute or pass a downscaling clip.scale < 1 to Page.captureScreenshot.
    const thumbBlock = extractTsMethodOrVarText(cdpSessionBlock, "cdpBrowser.ts", "captureThumbnail");
    assert.ok(thumbBlock, "CdpSession must define captureThumbnail()");
    assert.equal(
      /Math\.min\(\s*1\s*,\s*Math\.max\(\s*0\.25\s*,\s*maxWidth\s*\/\s*vw/.test(thumbBlock),
      false,
      "captureThumbnail() must NOT compute clip.scale = maxWidth / vw < 1 (triggers permanent Chromium Emulation shrink)",
    );
    assert.equal(
      /Page\.captureScreenshot[\s\S]{0,220}\bclip\b/.test(thumbBlock),
      false,
      "captureThumbnail() must NOT send a downscaled clip object to Page.captureScreenshot",
    );

    // 2. CdpSession must serialize Page.captureScreenshot calls across capturePng / captureOnce / captureThumbnail.
    assert.match(
      cdpSessionBlock,
      /(?:capture|screenshot|frame)(?:Queue|Lock|Serial|Chain|Mutex|Tail)|(?:enqueue|serialize|with)(?:Capture|Screenshot)/i,
      "CdpSession must serialize Page.captureScreenshot calls through a shared per-session queue/lock",
    );

    // 3. Page.screencastFrame must NOT blindly overwrite explicit this.viewportW / this.viewportH from frame metadata.
    const screencastMatch = /msg\.method\s*===\s*["']Page\.screencastFrame["'][\s\S]{0,900}this\.emitFrame\s*\(/.exec(
      cdpSessionBlock,
    );
    assert.ok(screencastMatch, "CdpSession must handle Page.screencastFrame");
    const scBlock = screencastMatch[0];
    const blindOverwrite =
      /if\s*\(\s*Number\.isFinite\(fw\)\s*&&\s*fw\s*>\s*0\s*\)\s*this\.viewportW\s*=\s*fw\s*;[\s\S]{0,120}if\s*\(\s*Number\.isFinite\(fh\)\s*&&\s*fh\s*>\s*0\s*\)\s*this\.viewportH\s*=\s*fh\s*;/.test(
        scBlock,
      );
    assert.equal(
      blindOverwrite,
      false,
      "onScreencastFrame must NOT unconditionally overwrite this.viewportW / this.viewportH from screencast metadata",
    );
  });

  test("BUG-AIB-STAGE-001b: AiBrowserTabPane.tsx removes local host 1600x1100 viewport clamp and maxWidth: 1440 screencast cap", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. Local loopback subscribePortalFrames must not cap maxWidth to 1440.
    const subMatch = /subscribePortalFrames\s*\([\s\S]{0,260}\)/.exec(aibSrc);
    const localOptsMatch = /isLocalHost\s*\?\s*\{([^}]+)\}/.exec(aibSrc);
    assert.ok(subMatch && localOptsMatch, "AiBrowserTabPane.tsx must configure local host subscribePortalFrames options");
    const maxWidthMatch = /maxWidth\s*:\s*(\d+)/.exec(localOptsMatch[1]!);
    if (maxWidthMatch) {
      const maxWidthVal = Number(maxWidthMatch[1]);
      assert.ok(
        maxWidthVal >= 1920,
        `Local host screencast maxWidth must be >= 1920 (not clamped to ${maxWidthVal}) so QHD/Retina stages stay crisp`,
      );
    }

    // 2. syncViewportToHost must not clamp local host viewport to 1600x1100.
    const syncVpBlock = extractTsMethodOrVarText(aibSrc, "AiBrowserTabPane.tsx", "syncViewportToHost");
    assert.ok(syncVpBlock, "AiBrowserTabPane.tsx must define syncViewportToHost");
    assert.equal(
      /Math\.min\(\s*1600\s*,\s*vp\.width\s*\)[\s\S]{0,80}Math\.min\(\s*1100\s*,\s*vp\.height\s*\)/.test(syncVpBlock),
      false,
      "syncViewportToHost must NOT clamp local host viewports to 1600x1100 (causes letterbox/blur on 1911x1314+ stages)",
    );
  });

  test("BUG-AIB-STAGE-002: Local AI spaces prefer/start standalone CEF when installed and attach CEF cleanly instead of stranding on headless CDP", () => {
    const hubSrc = readRepoText("apps/desktop/src/components/BrowserSpacesHub.tsx");
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. BrowserSpacesHub must probe/start standalone CEF when creating a local AI space before hostd opens headless Chrome.
    assert.match(
      hubSrc,
      /\bcefEngineStatus\b[\s\S]{0,600}\bcefEngineStart\b|\bensureLocalCefRunning\b/,
      "BrowserSpacesHub.tsx must probe and start installed standalone CEF before opening a new local AI space via browser.act",
    );

    // 2. AiBrowserTabPane must not permanently strand local spaces on CDP with `(!isAiAssociated && !portalItem)`.
    assert.equal(
      /cefTab\s*\|\|\s*\(\s*!isAiAssociated\s*&&\s*!portalItem\s*\)/.test(aibSrc),
      false,
      "AiBrowserTabPane.tsx must NOT block CEF adoption on `(!isAiAssociated && !portalItem)` when standalone CEF is installed & running",
    );
  });
});

// ===========================================================================
// Suite 2: BUG-AIB-CURSOR-001 — Cursor Policy (Zero Stuck/Double Cursor +
//          Dynamic Hover Cursor + Hostd Overlay Cleanup)
// ===========================================================================

describe("BUG-AIB-CURSOR-001: Cursor policy eliminates stuck idle cursor, double cursor, and stale hostd overlays", () => {
  test("BUG-AIB-CURSOR-001a: shouldShowPortalOverlayCursor runtime truth table enforces zero stuck cursor on mouseleave and zero double cursor", async () => {
    const modPath = repoPath("apps/desktop/src/lib/portalStageCoords.ts");
    assert.ok(
      existsSync(modPath),
      "Expected pure coordinate & cursor policy module apps/desktop/src/lib/portalStageCoords.ts to exist",
    );

    const mod = (await import(pathToFileURL(modPath).href)) as {
      shouldShowPortalOverlayCursor?: (input: {
        hasLiveFrame: boolean;
        controlMode: "view" | "pointer" | "trackpad";
        showRemoteCursor: boolean;
        hovering: boolean;
        agentCursorActive: boolean;
        hasExternalGhostPointer: boolean;
      }) => boolean;
    };
    assert.equal(
      typeof mod.shouldShowPortalOverlayCursor,
      "function",
      "portalStageCoords.ts must export shouldShowPortalOverlayCursor()",
    );

    const fn = mod.shouldShowPortalOverlayCursor!;

    // 1. No live frame -> NEVER show overlay cursor in any mode.
    for (const controlMode of ["view", "pointer", "trackpad"] as const) {
      assert.equal(
        fn({
          hasLiveFrame: false,
          controlMode,
          showRemoteCursor: true,
          hovering: false,
          agentCursorActive: true,
          hasExternalGhostPointer: false,
        }),
        false,
        `hasLiveFrame=false must return false for controlMode=${controlMode}`,
      );
    }

    // 2. View mode -> NEVER show overlay cursor.
    for (const hovering of [false, true]) {
      for (const agentCursorActive of [false, true]) {
        assert.equal(
          fn({
            hasLiveFrame: true,
            controlMode: "view",
            showRemoteCursor: true,
            hovering,
            agentCursorActive,
            hasExternalGhostPointer: false,
          }),
          false,
          `controlMode="view" must return false (hovering=${hovering}, agentCursorActive=${agentCursorActive})`,
        );
      }
    }

    // 3. Pointer mode + showRemoteCursor + !agentCursorActive -> MUST return false EVEN when hovering === false (fixes stuck fake cursor!).
    assert.equal(
      fn({
        hasLiveFrame: true,
        controlMode: "pointer",
        showRemoteCursor: true,
        hovering: false,
        agentCursorActive: false,
        hasExternalGhostPointer: false,
      }),
      false,
      "pointer mode with showRemoteCursor=true and !agentCursorActive must return false when hovering=false (ZERO stuck fake cursor on mouseleave)",
    );
    assert.equal(
      fn({
        hasLiveFrame: true,
        controlMode: "pointer",
        showRemoteCursor: true,
        hovering: true,
        agentCursorActive: false,
        hasExternalGhostPointer: false,
      }),
      false,
      "pointer mode with showRemoteCursor=true and !agentCursorActive must return false while human is hovering",
    );

    // 4. External .aib-ghost-pointer active -> MUST return false in pointer mode (ZERO double cursor!).
    for (const hovering of [false, true]) {
      for (const agentCursorActive of [false, true]) {
        assert.equal(
          fn({
            hasLiveFrame: true,
            controlMode: "pointer",
            showRemoteCursor: true,
            hovering,
            agentCursorActive,
            hasExternalGhostPointer: true,
          }),
          false,
          `hasExternalGhostPointer=true must return false to prevent double cursor (hovering=${hovering}, agentCursorActive=${agentCursorActive})`,
        );
      }
    }

    // 5. Pointer mode with active agentCursor and NO external ghost pointer (standalone portal) while not hovering -> true.
    assert.equal(
      fn({
        hasLiveFrame: true,
        controlMode: "pointer",
        showRemoteCursor: true,
        hovering: false,
        agentCursorActive: true,
        hasExternalGhostPointer: false,
      }),
      true,
      "pointer mode with active agentCursor and no external ghost pointer must display the remote agent cursor",
    );

    // 6. Pointer mode with showRemoteCursor=false while hovering -> true (virtual local pointer).
    assert.equal(
      fn({
        hasLiveFrame: true,
        controlMode: "pointer",
        showRemoteCursor: false,
        hovering: true,
        agentCursorActive: false,
        hasExternalGhostPointer: false,
      }),
      true,
      "pointer mode with showRemoteCursor=false while hovering must display overlay cursor",
    );

    // 7. Trackpad mode with live frame (and no external ghost pointer) -> ALWAYS true.
    for (const hovering of [false, true]) {
      assert.equal(
        fn({
          hasLiveFrame: true,
          controlMode: "trackpad",
          showRemoteCursor: true,
          hovering,
          agentCursorActive: false,
          hasExternalGhostPointer: false,
        }),
        true,
        `trackpad mode with live frame must return true (hovering=${hovering})`,
      );
    }
  });

  test("BUG-AIB-CURSOR-001b: PortalRemoteStage.tsx uses shouldShowPortalOverlayCursor, suppresses double cursor, and resolves dynamic hover cursor", () => {
    const stageSrc = readRepoText("apps/desktop/src/components/PortalRemoteStage.tsx");
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. PortalRemoteStage must delegate overlay cursor visibility to shouldShowPortalOverlayCursor.
    assert.match(
      stageSrc,
      /\bshouldShowPortalOverlayCursor\b/,
      "PortalRemoteStage.tsx must import and call shouldShowPortalOverlayCursor()",
    );

    // 2. Must NOT retain the buggy `|| !hovering` clause inside showOverlayCursor.
    assert.equal(
      /const\s+showOverlayCursor\s*=[\s\S]{0,220}\|\|\s*!hovering/.test(stageSrc),
      false,
      "PortalRemoteStage.tsx must NOT use `|| !hovering` in showOverlayCursor (paints stuck fake cursor on mouseleave)",
    );

    // 3. AiBrowserTabPane must tell PortalRemoteStage when an external ghost pointer is active so 2 cursors never overlap.
    assert.match(
      aibSrc,
      /<PortalRemoteStage\b[\s\S]{0,900}(?:hasExternalGhostPointer|suppressOverlayCursor|externalGhostPointer)\s*=/,
      "AiBrowserTabPane.tsx must pass external ghost pointer suppression to <PortalRemoteStage /> to prevent double cursors",
    );

    // 4. stageCursorStyle must not hardcode `"default"` unconditionally when remote CSS cursor is available.
    const cursorStyleMatch = /const\s+stageCursorStyle\s*=[\s\S]{0,360};/.exec(stageSrc);
    assert.ok(cursorStyleMatch, "PortalRemoteStage.tsx must compute stageCursorStyle");
    assert.equal(
      /showRemoteCursor\s*\?\s*["']default["']\s*:\s*["']none["']/.test(cursorStyleMatch[0]),
      false,
      'PortalRemoteStage.tsx stageCursorStyle must resolve dynamic remote CSS cursor (pointer/text/grab/default) instead of hardcoding showRemoteCursor ? "default" : "none"',
    );
  });

  test("BUG-AIB-CURSOR-001c: aiBrowserEngine.ts clears setCursorOverlay(null) and sp.cursor on finish, takeover, and auto-takeover", () => {
    const engineSrc = readRepoText("apps/hostd/src/aiBrowserEngine.ts");

    // 1. dispatchPortalInput auto-takeover branch must clear BOTH sp.cursor and sess.setCursorOverlay(null).
    const dispatchBlock = extractTsMethodOrVarText(engineSrc, "aiBrowserEngine.ts", "dispatchPortalInput");
    assert.ok(dispatchBlock, "aiBrowserEngine.ts must define dispatchPortalInput()");
    assert.match(
      dispatchBlock,
      /sp\.cursor\s*=\s*undefined/,
      "dispatchPortalInput auto-takeover must clear sp.cursor = undefined",
    );
    assert.match(
      dispatchBlock,
      /setCursorOverlay\s*\(\s*null\s*\)/,
      "dispatchPortalInput auto-takeover must call setCursorOverlay(null)",
    );

    // 2. op === "finish" kept-pages branch must clear setCursorOverlay(null).
    const finishMatch = /if\s*\(\s*op\s*===\s*["']finish["']\s*\)[\s\S]{0,2400}note:\s*["']已结束本次 AI 浏览任务空间["']/.exec(
      engineSrc,
    );
    assert.ok(finishMatch, 'aiBrowserEngine.ts must handle op === "finish"');
    assert.match(
      finishMatch[0],
      /setCursorOverlay\s*\(\s*null\s*\)/,
      'op === "finish" must call setCursorOverlay(null) on kept sessions',
    );

    // 3. op === "takeover" branch must clear setCursorOverlay(null).
    const takeoverMatch = /if\s*\(\s*op\s*===\s*["']takeover["']\s*\)[\s\S]{0,900}note:\s*["']已切换到用户手动接管模式["']/.exec(
      engineSrc,
    );
    assert.ok(takeoverMatch, 'aiBrowserEngine.ts must handle op === "takeover"');
    assert.match(
      takeoverMatch[0],
      /setCursorOverlay\s*\(\s*null\s*\)/,
      'op === "takeover" must call setCursorOverlay(null) on active session',
    );
  });
});

// ===========================================================================
// Suite 3: BUG-AIB-PARITY-001 — Full Feature Parity Across CDP & CEF
// ===========================================================================

describe("BUG-AIB-PARITY-001: Full toolbar, coordinate, annotation, and CEF/CDP parity in AiBrowserTabPane", () => {
  test("BUG-AIB-PARITY-001a: portalStageCoords.ts accurately transforms points & rects across letterbox, pillarbox, zoom (0.5x/1.5x/2.0x), and pan (<0.5px)", async () => {
    const modPath = repoPath("apps/desktop/src/lib/portalStageCoords.ts");
    assert.ok(
      existsSync(modPath),
      "Expected pure coordinate transform module apps/desktop/src/lib/portalStageCoords.ts to exist",
    );

    const mod = (await import(pathToFileURL(modPath).href)) as {
      computePortalFrameRect?: (m: {
        stageWidth: number;
        stageHeight: number;
        contentWidth: number;
        contentHeight: number;
        zoom?: number;
        panX?: number;
        panY?: number;
      }) => { left: number; top: number; width: number; height: number; scaleX: number; scaleY: number };
      stagePointToGuestPoint?: (
        stageX: number,
        stageY: number,
        m: {
          stageWidth: number;
          stageHeight: number;
          contentWidth: number;
          contentHeight: number;
          zoom?: number;
          panX?: number;
          panY?: number;
        },
      ) => { x: number; y: number; inside: boolean };
      guestPointToStagePoint?: (
        guestX: number,
        guestY: number,
        m: {
          stageWidth: number;
          stageHeight: number;
          contentWidth: number;
          contentHeight: number;
          zoom?: number;
          panX?: number;
          panY?: number;
        },
      ) => { x: number; y: number };
      guestRectToStageRect?: (
        rect: { x: number; y: number; width: number; height: number },
        m: {
          stageWidth: number;
          stageHeight: number;
          contentWidth: number;
          contentHeight: number;
          zoom?: number;
          panX?: number;
          panY?: number;
        },
      ) => { x: number; y: number; width: number; height: number };
    };

    assert.equal(typeof mod.computePortalFrameRect, "function", "Must export computePortalFrameRect");
    assert.equal(typeof mod.stagePointToGuestPoint, "function", "Must export stagePointToGuestPoint");
    assert.equal(typeof mod.guestPointToStagePoint, "function", "Must export guestPointToStagePoint");
    assert.equal(typeof mod.guestRectToStageRect, "function", "Must export guestRectToStageRect");

    const computeFrame = mod.computePortalFrameRect!;
    const toGuest = mod.stagePointToGuestPoint!;
    const toStage = mod.guestPointToStagePoint!;
    const rectToStage = mod.guestRectToStageRect!;

    const assertClose = (actual: number, expected: number, label: string) => {
      assert.ok(
        Math.abs(actual - expected) < 0.5,
        `${label}: expected ${actual} to be within 0.5px of ${expected}`,
      );
    };

    const scenarios = [
      {
        name: "QHD stage 1911x1314 with 1600x1100 content",
        m: { stageWidth: 1911, stageHeight: 1314, contentWidth: 1600, contentHeight: 1100, zoom: 1, panX: 0, panY: 0 },
      },
      {
        name: "Letterboxed 1200x1000 stage with 1600x900 content",
        m: { stageWidth: 1200, stageHeight: 1000, contentWidth: 1600, contentHeight: 900, zoom: 1, panX: 0, panY: 0 },
      },
      {
        name: "Pillarboxed 1600x800 stage with 800x800 content",
        m: { stageWidth: 1600, stageHeight: 800, contentWidth: 800, contentHeight: 800, zoom: 1, panX: 0, panY: 0 },
      },
      {
        name: "Zoomed OUT 0.5x on 1600x1100",
        m: { stageWidth: 1600, stageHeight: 1100, contentWidth: 1600, contentHeight: 1100, zoom: 0.5, panX: 0, panY: 0 },
      },
      {
        name: "Zoomed IN 1.5x with pan (40, -30)",
        m: { stageWidth: 1440, stageHeight: 900, contentWidth: 1280, contentHeight: 800, zoom: 1.5, panX: 40, panY: -30 },
      },
      {
        name: "Zoomed IN 2.0x with pan (-80, 50)",
        m: { stageWidth: 1200, stageHeight: 800, contentWidth: 1600, contentHeight: 900, zoom: 2.0, panX: -80, panY: 50 },
      },
    ];

    for (const sc of scenarios) {
      const frame = computeFrame(sc.m);
      assert.ok(frame.width > 0 && frame.height > 0, `${sc.name}: frame dimensions must be positive`);
      assert.ok(frame.scaleX > 0 && frame.scaleY > 0, `${sc.name}: scales must be positive`);

      // Check round-trip accuracy for interior points.
      const sampleGuestPoints = [
        { x: sc.m.contentWidth * 0.15, y: sc.m.contentHeight * 0.2 },
        { x: sc.m.contentWidth * 0.5, y: sc.m.contentHeight * 0.5 },
        { x: sc.m.contentWidth * 0.85, y: sc.m.contentHeight * 0.78 },
      ];
      for (const gp of sampleGuestPoints) {
        const sp = toStage(gp.x, gp.y, sc.m);
        const back = toGuest(sp.x, sp.y, sc.m);
        assert.equal(back.inside, true, `${sc.name}: round-tripped interior point must report inside=true`);
        assertClose(back.x, gp.x, `${sc.name} round-trip x`);
        assertClose(back.y, gp.y, `${sc.name} round-trip y`);
      }

      // Check guestRectToStageRect matches corner projections.
      const guestBox = { x: 120, y: 180, width: 280, height: 96 };
      const stageBox = rectToStage(guestBox, sc.m);
      const topLeft = toStage(guestBox.x, guestBox.y, sc.m);
      const botRight = toStage(guestBox.x + guestBox.width, guestBox.y + guestBox.height, sc.m);
      assertClose(stageBox.x, topLeft.x, `${sc.name} rect.x`);
      assertClose(stageBox.y, topLeft.y, `${sc.name} rect.y`);
      assertClose(stageBox.width, botRight.x - topLeft.x, `${sc.name} rect.width`);
      assertClose(stageBox.height, botRight.y - topLeft.y, `${sc.name} rect.height`);
    }

    // Explicit zoom-out geometry check: 0.5x must actually render half-size (not clamped to 1.0x!).
    const zoomedOut = computeFrame({
      stageWidth: 1600,
      stageHeight: 1100,
      contentWidth: 1600,
      contentHeight: 1100,
      zoom: 0.5,
    });
    assertClose(zoomedOut.width, 800, "0.5x zoom-out width");
    assertClose(zoomedOut.height, 550, "0.5x zoom-out height");

    // Explicit letterbox/pillarbox outside-frame checks.
    const letterboxOut = toGuest(600, 30, {
      stageWidth: 1200,
      stageHeight: 1000,
      contentWidth: 1600,
      contentHeight: 900,
    });
    assert.equal(letterboxOut.inside, false, "Top letterbox bar click must report inside=false");

    const pillarboxOut = toGuest(80, 400, {
      stageWidth: 1600,
      stageHeight: 800,
      contentWidth: 800,
      contentHeight: 800,
    });
    assert.equal(pillarboxOut.inside, false, "Left pillarbox bar click must report inside=false");
  });

  test("BUG-AIB-PARITY-001b: AiBrowserTabPane inverse-maps CDP grab/annotation coords, tracks guest scroll & hoveredPayload, and captures real grab PNG", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const overlaySrc = readRepoText("apps/desktop/src/components/BrowserAnnotationOverlay.tsx");

    // 1. AiBrowserTabPane must map stage clicks through stagePointToGuestPoint before probing guest DOM.
    assert.match(
      aibSrc,
      /\bstagePointToGuestPoint\b/,
      "AiBrowserTabPane.tsx must map CDP stage clicks via stagePointToGuestPoint() before elementFromPoint probing",
    );

    // 2. Guest annotation rects / pins must map back to stage coordinates via guestRectToStageRect or computePortalFrameRect.
    assert.match(
      `${aibSrc}\n${overlaySrc}`,
      /\b(?:guestRectToStageRect|guestPointToStagePoint)\b/,
      "CDP annotation pin/highlight positioning must project guest coordinates to stage coordinates via guestRectToStageRect/guestPointToStagePoint",
    );

    // 3. Live hoveredPayload must be wired into BrowserAnnotationOverlay / BrowserParityStageOverlays.
    assert.match(
      aibSrc,
      /\bhoveredPayload\s*=/,
      "AiBrowserTabPane.tsx must pass live hoveredPayload into annotation overlay for real-time element hover highlighting",
    );

    // 4. Guest scrollX / scrollY must be tracked dynamically (not permanently stuck at 0).
    assert.match(
      aibSrc,
      /window\.scrollX|documentElement\.scrollLeft|scrollX\s*:\s*(?!0\b)/,
      "AiBrowserTabPane.tsx must track live guest scrollX/scrollY into overlayViewport so pins follow scrolling",
    );

    // 5. handleCopyGrabScreenshot must capture real PNG instead of hardcoded fallback toast.
    assert.equal(
      aibSrc.includes("当前模式无独立元素截图，已复制元素上下文"),
      false,
      'AiBrowserTabPane.tsx must capture a real PNG for handleCopyGrabScreenshot instead of returning hardcoded "当前模式无独立元素截图，已复制元素上下文"',
    );
  });

  test("BUG-AIB-PARITY-001c: CEF engine (ipc.rs, engine.rs), Tauri (cef_host.rs, lib.rs), and desktop bridge (bridge.ts, native.ts) implement cefTabEval and cefTabSetZoom", () => {
    const ipcRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/ipc.rs");
    const engineRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/engine.rs");
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const libRs = readRepoText("apps/desktop/src-tauri/src/lib.rs");
    const bridgeTs = readRepoText("apps/desktop/src/lib/bridge.ts");
    const nativeTs = readRepoText("apps/desktop/src/lib/native.ts");

    // 1. CEF engine HTTP IPC routes: /v1/tabs/{id}/eval and /v1/tabs/{id}/zoom.
    assert.match(ipcRs, /\(\s*["']POST["']\s*,\s*["']eval["']\s*\)/, 'cef ipc.rs must expose ("POST", "eval") route');
    assert.match(ipcRs, /\(\s*["']POST["']\s*,\s*["']zoom["']\s*\)/, 'cef ipc.rs must expose ("POST", "zoom") route');

    // 2. CEF engine implementation: DevTools Runtime.evaluate + host.set_zoom_level.
    assert.match(engineRs, /Runtime\.evaluate/, "cef engine.rs must evaluate JS via DevTools Runtime.evaluate");
    assert.match(engineRs, /\bset_zoom_level\b/, "cef engine.rs must apply zoom via CEF host.set_zoom_level");

    // 3. Tauri commands in cef_host.rs & registered in lib.rs.
    assert.match(cefHostRs, /pub\s+async\s+fn\s+cef_tab_eval\b/, "cef_host.rs must define pub async fn cef_tab_eval");
    assert.match(
      cefHostRs,
      /pub\s+async\s+fn\s+cef_tab_set_zoom\b/,
      "cef_host.rs must define pub async fn cef_tab_set_zoom",
    );
    assert.match(libRs, /cef_host::cef_tab_eval\b/, "lib.rs must register cef_host::cef_tab_eval");
    assert.match(libRs, /cef_host::cef_tab_set_zoom\b/, "lib.rs must register cef_host::cef_tab_set_zoom");

    // 4. Desktop TypeScript bridge & native facade.
    assert.match(bridgeTs, /export\s+(?:async\s+)?function\s+cefTabEval\b/, "bridge.ts must export cefTabEval");
    assert.match(
      bridgeTs,
      /export\s+(?:async\s+)?function\s+cefTabSetZoom\b/,
      "bridge.ts must export cefTabSetZoom",
    );
    assert.match(nativeTs, /\bcefTabEval\s*:/, "native.ts must expose cefTabEval");
    assert.match(nativeTs, /\bcefTabSetZoom\s*:/, "native.ts must expose cefTabSetZoom");
  });

  test("BUG-AIB-PARITY-001d: CEF uses frozen backdrop on blocking overlays/armed-pick, docks BrowserFindBar outside CEF stage, and centers viewport preset bounds", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. Frozen backdrop sourced from cefTabFramePng when CEF NSView is hidden behind overlays/armed-pick.
    assert.match(
      aibSrc,
      /\b(?:frozenBackdropSrc|cefBackdropSrc|stageBackdropSrc)\b/,
      "AiBrowserTabPane.tsx must capture and render a frozen backdrop (via cefTabFramePng) when hiding the CEF NSView behind popovers/sheets/armed-pick",
    );
    assert.match(
      aibSrc,
      /grabState\.status\s*===\s*["']armed["'][\s\S]{0,260}(?:annotationBlockingOverlay|cefSurface|backdrop|Backdrop)|(?:annotationBlockingOverlay|cefOverlayOccluded|cefNeedsBackdrop)[\s\S]{0,260}grabState\.status\s*===\s*["']armed["']/,
      'AiBrowserTabPane.tsx must ensure armed grab/annotate mode on CEF does not leave the native NSView blocking clicks (tuck NSView behind frozen backdrop without breaking BUG-NAT-007a)',
    );

    // 2. Opening Find must NOT hide/blank CEF surface; BrowserFindBar must be docked outside the CEF stage container.
    const visMatch = /const\s+cefSurfaceVisible\s*=\s*Boolean\s*\(([\s\S]*?)\)\s*;/.exec(aibSrc);
    assert.ok(visMatch, "AiBrowserTabPane.tsx must define cefSurfaceVisible");
    assert.equal(
      /!findState\.open/.test(visMatch[1]!),
      false,
      "cefSurfaceVisible must NOT include `!findState.open` — dock BrowserFindBar outside the CEF stage so opening Find never blanks the page",
    );

    const findBarIdx = aibSrc.indexOf("<BrowserFindBar");
    const stageWrapIdx = aibSrc.indexOf("ref={stageWrapRef}");
    assert.ok(findBarIdx >= 0 && stageWrapIdx >= 0, "AiBrowserTabPane.tsx must render BrowserFindBar and stageWrapRef");
    assert.ok(
      findBarIdx < stageWrapIdx,
      "BrowserFindBar must be docked outside (above) the stageWrapRef native CEF surface host so ResizeObserver shrinks CEF cleanly",
    );

    // 3. CEF viewport preset must center the native NSView bounds inside stageRect instead of passing raw full stageRect.
    const cefBoundsEffect = /native\.cefSurfaceSetBounds\s*\([\s\S]{0,180}\)/.exec(aibSrc);
    assert.ok(cefBoundsEffect, "AiBrowserTabPane.tsx must call native.cefSurfaceSetBounds()");
    assert.equal(
      /native\.cefSurfaceSetBounds\s*\(\s*cefTab\.tabId\s*,\s*stageRect\s*\)/.test(cefBoundsEffect[0]),
      false,
      "cefSurfaceSetBounds must center the NSView rect when activeViewportPreset is active instead of unconditionally passing raw uncentered stageRect",
    );
  });

  test("BUG-AIB-PARITY-001e: CDP PortalRemoteStage allows zooming OUT (<100%) and AiBrowserTabPane applies real CEF zoom via cefTabSetZoom", () => {
    const stageSrc = readRepoText("apps/desktop/src/components/PortalRemoteStage.tsx");
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const adapterSrc = readOptionalRepoText("apps/desktop/src/lib/browserEngineAdapter.ts");

    // 1. PortalRemoteStage must NOT clamp zoom to Math.max(1, zoom) (blocks all <100% zoom-out).
    assert.equal(
      /const\s+z\s*=\s*Math\.max\(\s*1\s*,\s*zoom\s*\)/.test(stageSrc),
      false,
      "PortalRemoteStage.tsx must NOT clamp `z = Math.max(1, zoom)` — zooming out (<100%) must visibly scale down",
    );

    // 2. AiBrowserTabPane (directly or via browserEngineAdapter) must forward zoom changes to CEF via cefTabSetZoom.
    assert.match(
      `${aibSrc}\n${adapterSrc}`,
      /\bcefTabSetZoom\b/,
      "AiBrowserTabPane.tsx / browserEngineAdapter.ts must apply zoom factor to standalone CEF tabs via native.cefTabSetZoom()",
    );
  });

  test("BUG-AIB-PARITY-001f: CDP viewport preset resets to stageBox on 'default', color-scheme re-applies on navigation/reload, and Find clears highlights on close", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. Switching Viewport Preset back to "default" (activeViewportPreset === null) must NOT return early as a no-op.
    assert.equal(
      /useEffect\s*\(\s*\(\)\s*=>\s*\{\s*if\s*\(\s*!activeViewportPreset\s*\)\s*return\s*;\s*syncViewportToHost/.test(
        aibSrc,
      ),
      false,
      'Switching Viewport Preset back to "default" must restore CDP viewport to live stageBox via syncViewportToHost instead of returning early',
    );

    // 2. Per-site color-scheme effect must depend on full navigation URL / reload signal (not only currentOrigin),
    //    or delegate to shared useBrowserParityController resyncGuestOverlays.
    if (!/\buseBrowserParityController\b/.test(aibSrc)) {
      const colorSchemeEffect = /Emulation\.setEmulatedMedia[\s\S]{0,500}\[\s*([^\]]+)\s*\]\s*\)\s*;/.exec(aibSrc);
      assert.ok(colorSchemeEffect, "AiBrowserTabPane.tsx must apply per-site color-scheme override in an effect");
      assert.match(
        colorSchemeEffect[1]!,
        /\b(?:currentUrl|reloadSeq|navSeq|docGeneration|loadSeq)\b/,
        "Per-site color-scheme effect must include currentUrl (or reload/nav generation) in its deps so same-origin navigations and reloads re-apply the scheme",
      );
    }

    // 3. Closing BrowserFindBar must clear selection / CSS.highlights in the guest page.
    assert.equal(
      /onClose=\{\(\)\s*=>\s*setFindState\(\(prev\)\s*=>\s*closeFindInPage\(prev\)\)\}/.test(aibSrc),
      false,
      "Closing BrowserFindBar must clear guest selection/highlights instead of only calling closeFindInPage(prev)",
    );
  });

  test("BUG-AIB-PARITY-001g: ShellWork.tsx passes active prop to AiBrowserTabPane and AiBrowserTabPane honors active for CEF visibility", () => {
    const shellSrc = readRepoText("apps/desktop/src/shell/ShellWork.tsx");
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // 1. ShellWork.tsx renders <AiBrowserTabPane ... active={...} />
    const aibCallMatch = /<AiBrowserTabPane\b([\s\S]*?)\/>/.exec(shellSrc);
    assert.ok(aibCallMatch, "ShellWork.tsx must render <AiBrowserTabPane />");
    assert.match(
      aibCallMatch[1]!,
      /\bactive\s*=/,
      "ShellWork.tsx must pass `active` prop into <AiBrowserTabPane /> (matching NativeWebSpaceTabHost)",
    );

    // 2. AiBrowserTabPane accepts `active` prop and gates cefSurfaceVisible on it.
    const propsMatch = /export\s+function\s+AiBrowserTabPane\s*\(\s*\{([\s\S]{0,600})\}/.exec(aibSrc);
    assert.ok(propsMatch, "AiBrowserTabPane.tsx must export AiBrowserTabPane");
    assert.match(propsMatch[1]!, /\bactive\b/, "AiBrowserTabPane must accept an `active` prop");

    const visMatch = /const\s+cefSurfaceVisible\s*=\s*Boolean\s*\(([\s\S]*?)\)\s*;/.exec(aibSrc);
    assert.ok(visMatch, "AiBrowserTabPane.tsx must define cefSurfaceVisible");
    assert.match(
      visMatch[1]!,
      /\bactive\b/,
      "cefSurfaceVisible must gate on `active` so hidden background tabs never leak native CEF NSView overlays",
    );
  });
});

// ===========================================================================
// Suite 4: BUG-AIB-DIAG-001 — Browser Diagnostic Telemetry & Scenario Repro
// ===========================================================================

describe("BUG-AIB-DIAG-001: Browser diagnostic telemetry detects anomalies and builds redacted Chinese repro reports", () => {
  test("BUG-AIB-DIAG-001a: browserDiagTelemetry.ts detects shrunken geometry, double/stuck cursors, and records structured thumb/tool events", async () => {
    const modPath = repoPath("apps/desktop/src/lib/browserDiagTelemetry.ts");
    assert.ok(
      existsSync(modPath),
      "Expected diagnostic telemetry module apps/desktop/src/lib/browserDiagTelemetry.ts to exist",
    );

    const mod = (await import(pathToFileURL(modPath).href)) as {
      trackBrowserStageGeometry?: (data: {
        engine: string;
        stageWidth: number;
        stageHeight: number;
        frameWidth: number;
        frameHeight: number;
        viewportWidth: number;
        viewportHeight: number;
        dpr: number;
        zoom: number;
      }) => { anomalous: boolean; fillRatio: number; reason?: string };
      trackBrowserCursorState?: (data: {
        engine: string;
        owner: "agent" | "user" | "none";
        overlayCount: number;
        hovering: boolean;
        cursorKind?: string;
        x?: number;
        y?: number;
      }) => { anomalous: boolean; reason?: string };
      trackBrowserToolAction?: (data: {
        engine: string;
        tool: "grab" | "annotate" | "markup" | "find" | "zoom" | "viewport" | "color-scheme" | "devtools" | "cookie";
        phase: "start" | "ok" | "error";
        detail?: string;
        durationMs?: number;
      }) => void;
      trackBrowserThumbQuality?: (data: {
        spaceId: string;
        width: number;
        height: number;
        maxChannelStd: number;
        dominantRatio: number;
        accepted: boolean;
        reason?: string;
      }) => void;
      getRecentBrowserDiagEvents?: (
        limit?: number,
      ) => Array<{
        ts: number;
        kind: string;
        level: "info" | "warn" | "error";
        summary: string;
        data: Record<string, unknown>;
      }>;
      clearBrowserDiagEvents?: () => void;
    };

    assert.equal(typeof mod.trackBrowserStageGeometry, "function", "Must export trackBrowserStageGeometry");
    assert.equal(typeof mod.trackBrowserCursorState, "function", "Must export trackBrowserCursorState");
    assert.equal(typeof mod.trackBrowserToolAction, "function", "Must export trackBrowserToolAction");
    assert.equal(typeof mod.trackBrowserThumbQuality, "function", "Must export trackBrowserThumbQuality");
    assert.equal(typeof mod.getRecentBrowserDiagEvents, "function", "Must export getRecentBrowserDiagEvents");
    assert.equal(typeof mod.clearBrowserDiagEvents, "function", "Must export clearBrowserDiagEvents");

    mod.clearBrowserDiagEvents!();
    assert.equal(mod.getRecentBrowserDiagEvents!().length, 0, "clearBrowserDiagEvents() must empty the buffer");

    // 1. Shrunken 1/4 frame (560x385 inside 1600x1100 viewport / 1911x1314 stage) -> anomalous: true, fillRatio < 0.75.
    const badGeom = mod.trackBrowserStageGeometry!({
      engine: "cdp",
      stageWidth: 1911,
      stageHeight: 1314,
      frameWidth: 560,
      frameHeight: 385,
      viewportWidth: 1600,
      viewportHeight: 1100,
      dpr: 1,
      zoom: 1,
    });
    assert.equal(badGeom.anomalous, true, "560x385 frame inside 1600x1100 viewport must be flagged anomalous");
    assert.ok(badGeom.fillRatio < 0.75, `Expected fillRatio < 0.75, got ${badGeom.fillRatio}`);
    assert.ok(badGeom.reason && badGeom.reason.length > 0, "Anomalous stage geometry must include a reason");

    // 2. Healthy full-bleed 1600x1100 frame -> anomalous: false.
    const goodGeom = mod.trackBrowserStageGeometry!({
      engine: "cdp",
      stageWidth: 1600,
      stageHeight: 1100,
      frameWidth: 1600,
      frameHeight: 1100,
      viewportWidth: 1600,
      viewportHeight: 1100,
      dpr: 1,
      zoom: 1,
    });
    assert.equal(goodGeom.anomalous, false, "Full-bleed 1600x1100 frame must NOT be flagged anomalous");
    assert.ok(goodGeom.fillRatio >= 0.75, `Expected healthy fillRatio >= 0.75, got ${goodGeom.fillRatio}`);

    // 3. Double cursor (overlayCount: 2) -> anomalous: true.
    const doubleCursor = mod.trackBrowserCursorState!({
      engine: "cdp",
      owner: "agent",
      overlayCount: 2,
      hovering: false,
      x: 320,
      y: 220,
    });
    assert.equal(doubleCursor.anomalous, true, "overlayCount=2 (double cursor) must be flagged anomalous");
    assert.ok(doubleCursor.reason && doubleCursor.reason.length > 0);

    // 4. Stuck idle cursor (owner: "none", overlayCount: 1) -> anomalous: true.
    const stuckCursor = mod.trackBrowserCursorState!({
      engine: "cdp",
      owner: "none",
      overlayCount: 1,
      hovering: false,
    });
    assert.equal(stuckCursor.anomalous, true, 'owner="none" with overlayCount=1 (stuck idle cursor) must be flagged anomalous');

    // 5. Clean human hover & clean single agent cursor -> anomalous: false.
    const cleanHuman = mod.trackBrowserCursorState!({
      engine: "cdp",
      owner: "user",
      overlayCount: 0,
      hovering: true,
      cursorKind: "pointer",
    });
    assert.equal(cleanHuman.anomalous, false, "Clean human hover with 0 overlays must not be flagged anomalous");

    const cleanAgent = mod.trackBrowserCursorState!({
      engine: "cdp",
      owner: "agent",
      overlayCount: 1,
      hovering: false,
      x: 420,
      y: 280,
    });
    assert.equal(cleanAgent.anomalous, false, "Clean single agent cursor must not be flagged anomalous");

    // 6. Thumbnail quality & tool action recording.
    mod.trackBrowserThumbQuality!({
      spaceId: "sp-1",
      width: 640,
      height: 640,
      maxChannelStd: 0.4,
      dominantRatio: 0.995,
      accepted: false,
      reason: "solid_color_frame",
    });
    mod.trackBrowserToolAction!({
      engine: "cdp",
      tool: "annotate",
      phase: "start",
      detail: "armed element pick",
    });
    mod.trackBrowserToolAction!({
      engine: "cef",
      tool: "find",
      phase: "error",
      detail: "eval timeout",
      durationMs: 1200,
    });

    const events = mod.getRecentBrowserDiagEvents!(20);
    assert.ok(events.length >= 5, `Expected >= 5 diagnostic events recorded, got ${events.length}`);
    assert.ok(
      events.some((e) => e.kind === "stage.geometry" && e.level === "warn"),
      "Anomalous stage geometry must record a warn-level stage.geometry event",
    );
    assert.ok(
      events.some((e) => e.kind === "cursor.state" && e.level === "warn"),
      "Anomalous cursor state must record a warn-level cursor.state event",
    );
    assert.ok(
      events.some((e) => e.kind === "thumb.quality"),
      "trackBrowserThumbQuality must record a thumb.quality event",
    );
    assert.ok(
      events.some((e) => e.kind === "tool.action" && e.level === "error"),
      'trackBrowserToolAction with phase="error" must record an error-level tool.action event',
    );

    const limited = mod.getRecentBrowserDiagEvents!(2);
    assert.equal(limited.length, 2, "getRecentBrowserDiagEvents(limit) must honor limit");
  });

  test("BUG-AIB-DIAG-001b: formatScenarioReproReport outputs readable Chinese repro timeline and strips tokens/cookies", async () => {
    const modPath = repoPath("apps/desktop/src/lib/browserDiagTelemetry.ts");
    assert.ok(
      existsSync(modPath),
      "Expected diagnostic telemetry module apps/desktop/src/lib/browserDiagTelemetry.ts to exist",
    );

    const mod = (await import(pathToFileURL(modPath).href)) as {
      clearBrowserDiagEvents?: () => void;
      trackBrowserStageGeometry?: (data: {
        engine: string;
        stageWidth: number;
        stageHeight: number;
        frameWidth: number;
        frameHeight: number;
        viewportWidth: number;
        viewportHeight: number;
        dpr: number;
        zoom: number;
      }) => { anomalous: boolean; fillRatio: number; reason?: string };
      trackBrowserCursorState?: (data: {
        engine: string;
        owner: "agent" | "user" | "none";
        overlayCount: number;
        hovering: boolean;
      }) => { anomalous: boolean; reason?: string };
      trackBrowserToolAction?: (data: {
        engine: string;
        tool: "grab" | "annotate" | "markup" | "find" | "zoom" | "viewport" | "color-scheme" | "devtools" | "cookie";
        phase: "start" | "ok" | "error";
        detail?: string;
        durationMs?: number;
      }) => void;
      formatScenarioReproReport?: (snapshot: {
        engine: string;
        url?: string;
        stageRect?: { width: number; height: number };
        viewport?: { width: number; height: number };
        cursorOwner?: string;
        annotationCount?: number;
        activeTool?: string;
      }) => string;
    };

    assert.equal(typeof mod.formatScenarioReproReport, "function", "Must export formatScenarioReproReport");

    mod.clearBrowserDiagEvents!();
    mod.trackBrowserStageGeometry!({
      engine: "cdp",
      stageWidth: 1911,
      stageHeight: 1314,
      frameWidth: 560,
      frameHeight: 385,
      viewportWidth: 1600,
      viewportHeight: 1100,
      dpr: 1,
      zoom: 1,
    });
    mod.trackBrowserCursorState!({
      engine: "cdp",
      owner: "none",
      overlayCount: 1,
      hovering: false,
    });
    mod.trackBrowserToolAction!({
      engine: "cdp",
      tool: "cookie",
      phase: "ok",
      detail:
        "Authorization: Bearer dummy-auth-token-must-never-leak; Cookie: SESSIONID=fake-session-cookie-must-never-leak",
    });

    const report = mod.formatScenarioReproReport!({
      engine: "cdp",
      url: "https://example.com/watch?token=example_secret_token_must_never_leak&session=dummy_sess&id=7",
      stageRect: { width: 1911, height: 1314 },
      viewport: { width: 1600, height: 1100 },
      cursorOwner: "none",
      annotationCount: 2,
      activeTool: "annotate",
    });

    assert.equal(typeof report, "string");
    assert.ok(report.length >= 80, "Repro report must contain structured diagnostic content");
    assert.match(report, /[\u4e00-\u9fff]/, "Repro report must be written in readable Chinese");
    assert.match(report, /1911[\s×x]+1314/, "Repro report must include stageRect dimensions");
    assert.match(report, /1600[\s×x]+1100/, "Repro report must include viewport dimensions");
    assert.match(report, /cdp/i, "Repro report must include active engine identifier");
    assert.match(report, /异常|告警|warn/i, "Repro report must highlight detected anomalies");
    assert.match(report, /时间线|事件|timeline/i, "Repro report must include recent diagnostic timeline");

    // Strict secret / token / cookie redaction assertions.
    for (const secret of [
      "dummy-auth-token-must-never-leak",
      "fake-session-cookie-must-never-leak",
      "example_secret_token_must_never_leak",
      "dummy_sess",
    ]) {
      assert.equal(
        report.includes(secret),
        false,
        `formatScenarioReproReport must redact sensitive value "${secret}"`,
      );
    }
  });

  test('BUG-AIB-DIAG-001c: browserDiagTelemetry is wired into AiBrowserTabPane, PortalRemoteStage, and WorkbenchView with 1-click "复制场景复现报告" in browser ⋯ menu', () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const stageSrc = readRepoText("apps/desktop/src/components/PortalRemoteStage.tsx");
    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    const parityToolbarSrc = readOptionalRepoText("apps/desktop/src/components/BrowserParityToolbar.tsx");

    assert.match(
      aibSrc,
      /browserDiagTelemetry/,
      "AiBrowserTabPane.tsx must integrate browserDiagTelemetry",
    );
    assert.match(
      stageSrc,
      /browserDiagTelemetry/,
      "PortalRemoteStage.tsx must integrate browserDiagTelemetry (stage geometry & cursor anomaly tracking)",
    );
    assert.match(
      wbSrc,
      /browserDiagTelemetry/,
      "WorkbenchView.tsx must integrate browserDiagTelemetry",
    );

    const menusCombined = `${aibSrc}\n${wbSrc}\n${parityToolbarSrc}`;
    assert.match(
      menusCombined,
      /复制场景复现报告/,
      'Browser ⋯ menu must expose a 1-click "复制场景复现报告" action',
    );
    assert.match(
      menusCombined,
      /\bformatScenarioReproReport\b/,
      'Browser ⋯ menu "复制场景复现报告" action must call formatScenarioReproReport()',
    );
  });
});
