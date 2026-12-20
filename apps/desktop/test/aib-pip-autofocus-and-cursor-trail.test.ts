/**
 * Permanent deterministic regression & real Headless Chrome rendering suite covering:
 *  1. AI Browser multi-space auto-focus (`#1 -> #2` on genuinely NEW AI open/action/cursor timestamp),
 *     manual pill-click & takeover respect (including cross-host clock skew baseline protection),
 *     frame-only `updatedAt` churn anti-flicker, and `mergePortalItemUpdatedAt` action stamping
 *  2. `previewFps(hostId, localHostId, isDirect)` P2P 3rd arg wiring in `AiBrowserFloatingPiP.tsx`
 *     (60 FPS local, 30 FPS direct P2P, 15 FPS relay) & proportional downscale frame acceptance
 *  3. Persistent virtual cursor during `ownership === "agentWorking"` beyond `AI_CURSOR_STALE_MS` (5.5s),
 *     while preserving existing `isAiCursorOverlayVisible` pure contract and zero SVG trail lines
 *  4. Real Headless Chrome rendering of `<AiBrowserCursorOverlay />` + `<AiBrowserCursorTrailLayer />`
 *     verifying persistent pointer visibility after >5.5s, live `<canvas>` motion trail & click ripple
 *     pixels via `getImageData()`, and immediate unmount/clear on ownership exit (`user` / `agentHandoff`)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserCursorOverlay, PortalItem } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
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
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const hostdRequire = createRequire(path.resolve(REPO_ROOT, "apps/hostd/package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");
const vite = desktopRequire("vite") as typeof import("vite");
const WsClient = hostdRequire("ws") as typeof import("ws");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-hotfix3-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-hotfix3-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-hotfix3-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-hotfix3-stub:asset", shortCircuit: true };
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
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-hotfix3-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-hotfix3-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-hotfix3-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-hotfix3-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-hotfix3-stub:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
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

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  getFloatingPipAiActionAt,
  resolveAutoFocusFloatingPipItem,
  resolveStickyFloatingPipItem,
} = await import("../src/lib/aiBrowserPip.ts");
const {
  LOCAL_PREVIEW_FPS,
  REMOTE_PREVIEW_DEFAULT_FPS,
  REMOTE_PREVIEW_DIRECT_FPS,
  previewFps,
} = await import("../src/lib/previewFrames.ts");
const { mergePortalItemUpdatedAt } = await import("../src/lib/portalClient.ts");
const {
  AI_CURSOR_STALE_MS,
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
} = await import("../src/components/AiBrowserCursorOverlay.tsx");
const {
  AiBrowserCursorTrailLayer,
  CURSOR_TRAIL_MAX_POINTS,
  pushCursorTrailWaypoint,
  resolveTrailSegmentAlpha,
} = await import("../src/components/AiBrowserCursorTrailLayer.tsx");

function readDesktop(relPath: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, relPath), "utf8");
}

function makeSpacePortal(id: string, overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id,
    hostId: "host-remote",
    kind: "browser",
    title: `Space ${id}`,
    url: `https://example.com/${id}`,
    canInteract: true,
    aiBrowserSpaceId: id,
    aiBrowserOwnership: "agentWorking",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "linux") {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  for (const bin of ["google-chrome", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) candidates.push(r.stdout.trim());
  }
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return null;
}

describe("1. AI Browser multi-space auto-focus (#1 -> #2), manual click respect & mergePortalItemUpdatedAt", () => {
  test("mergePortalItemUpdatedAt propagates aiBrowserLastActionAt and triggers on cursor/status/page/url changes", () => {
    const prev = makeSpacePortal("ptl-aib-1", {
      updatedAt: 10_000,
      aiBrowserLastActionAt: 10_000,
      aiBrowserPageLabel: "p1",
      aiBrowserStatusText: "已打开首页",
      url: "https://example.com/1",
      aiBrowserCursor: { x: 100, y: 100, viewportW: 1280, viewportH: 800, op: "open", at: 10_000 },
    });

    // Cursor move with stale incoming updatedAt still advances via eventAt
    const afterCursor = mergePortalItemUpdatedAt(
      prev,
      {
        ...prev,
        updatedAt: 9_000,
        aiBrowserCursor: { x: 320, y: 240, viewportW: 1280, viewportH: 800, op: "click", at: 12_500 },
      },
      12_500,
    );
    assert.equal(afterCursor.updatedAt, 12_500);
    assert.equal(afterCursor.aiBrowserLastActionAt, 12_500);

    // URL / page / status changes each trigger monotonic advancement
    const afterUrl = mergePortalItemUpdatedAt(
      afterCursor,
      { ...afterCursor, url: "https://example.com/2", updatedAt: 12_000 },
      13_000,
    );
    assert.equal(afterUrl.updatedAt, 13_000);
    assert.equal(afterUrl.aiBrowserLastActionAt, 13_000);

    const afterStatus = mergePortalItemUpdatedAt(
      afterUrl,
      { ...afterUrl, aiBrowserStatusText: "点击登录", updatedAt: 12_000 },
      14_000,
    );
    assert.equal(afterStatus.updatedAt, 14_000);
    assert.equal(afterStatus.aiBrowserLastActionAt, 14_000);

    const afterPage = mergePortalItemUpdatedAt(
      afterStatus,
      { ...afterStatus, aiBrowserPageLabel: "p2", updatedAt: 12_000 },
      15_000,
    );
    assert.equal(afterPage.updatedAt, 15_000);
    assert.equal(afterPage.aiBrowserLastActionAt, 15_000);
  });

  test("auto-switches #1 -> #2 on genuinely NEW AI action, respects manual pill click until newer AI action, and ignores frame-only updatedAt churn", () => {
    const sp1 = makeSpacePortal("ptl-aib-1", {
      createdAt: 1_000,
      updatedAt: 10_000,
      aiBrowserLastActionAt: 10_000,
    });
    const sp2Initial = makeSpacePortal("ptl-aib-2", {
      createdAt: 2_000,
      updatedAt: 9_000,
      aiBrowserLastActionAt: 9_000,
    });

    // 1. Frame-only updatedAt churn on #2 (no new AI action) MUST stay sticky on #1
    const stickyFrameChurn = resolveAutoFocusFloatingPipItem({
      items: [{ ...sp2Initial, updatedAt: 99_999 }, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: null,
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 9_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(stickyFrameChurn?.id, "ptl-aib-1", "frame-only updatedAt churn must not steal focus");

    // 2. #2 receives a genuinely NEW AI action strictly newer than #1 (12_000 > 10_000) -> auto-focus #2!
    const sp2NewAction = { ...sp2Initial, updatedAt: 12_000, aiBrowserLastActionAt: 12_000 };
    const switchedTo2 = resolveAutoFocusFloatingPipItem({
      items: [sp2NewAction, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: null,
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 9_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(switchedTo2?.id, "ptl-aib-2", "newer AI action on #2 must auto-focus #2");

    // 3. Brand-new space #3 opens while #2 is active (not in prevActionAtById, actionAt 13_000 > 12_000) -> auto-focus #3!
    const sp3Opened = makeSpacePortal("ptl-aib-3", {
      createdAt: 13_000,
      updatedAt: 13_000,
      aiBrowserLastActionAt: 13_000,
    });
    const switchedTo3 = resolveAutoFocusFloatingPipItem({
      items: [sp3Opened, sp2NewAction, sp1],
      prevActiveId: "ptl-aib-2",
      userSelectedId: null,
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(switchedTo3?.id, "ptl-aib-3", "newly opened #3 with newer AI action must auto-focus");

    // 4. User manually clicks #1 at t=15_000 (capturing baseline {1: 10_000, 2: 12_000}) -> stays on #1!
    const manualStay = resolveAutoFocusFloatingPipItem({
      items: [sp2NewAction, sp1],
      prevActiveId: "ptl-aib-2",
      userSelectedId: "ptl-aib-1",
      manualSelectAt: 15_000,
      manualBaselineById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(manualStay?.id, "ptl-aib-1", "manual pill click on #1 must be respected");

    // 5. Delayed/older AI event on #2 (14_000 <= manualSelectAt 15_000) MUST NOT break user's manual click!
    const sp2BeforeManual = { ...sp2Initial, aiBrowserLastActionAt: 14_000 };
    const stillManual = resolveAutoFocusFloatingPipItem({
      items: [sp2BeforeManual, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: "ptl-aib-1",
      manualSelectAt: 15_000,
      manualBaselineById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(stillManual?.id, "ptl-aib-1", "older AI action <= manualSelectAt must not override manual click");

    // 6. Strictly NEWER AI cursor action on #2 AFTER manual click (18_000 > 15_000) -> auto-switches to #2!
    const sp2AfterManual = {
      ...sp2Initial,
      aiBrowserLastActionAt: 18_000,
      aiBrowserCursor: { x: 400, y: 260, viewportW: 1280, viewportH: 800, op: "click", at: 18_000 },
    };
    const autoAfterManual = resolveAutoFocusFloatingPipItem({
      items: [sp2AfterManual, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: "ptl-aib-1",
      manualSelectAt: 15_000,
      manualBaselineById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(autoAfterManual?.id, "ptl-aib-2", "strictly newer AI action after manual click must auto-focus #2");

    // 7. Protected 4-arg resolveStickyFloatingPipItem signature stays completely intact
    assert.equal(resolveStickyFloatingPipItem.length, 4);
    assert.equal(
      resolveStickyFloatingPipItem([sp2AfterManual, sp1], "ptl-aib-1", null, (it) => it.aiBrowserOwnership)?.id,
      "ptl-aib-1",
    );
  });
});

describe("2. previewFps P2P 3rd arg, proportional frame acceptance & persistent cursor invariants", () => {
  test("previewFps returns 30 FPS for direct P2P and AiBrowserFloatingPiP wires 3rd arg isDirect from liveStore", () => {
    assert.equal(previewFps("host-a", "host-a", false), LOCAL_PREVIEW_FPS);
    assert.equal(previewFps("host-b", "host-a", true), REMOTE_PREVIEW_DIRECT_FPS);
    assert.equal(previewFps("host-b", "host-a", false), REMOTE_PREVIEW_DEFAULT_FPS);

    const pipSrc = readDesktop("src/components/AiBrowserFloatingPiP.tsx");
    assert.match(
      pipSrc,
      /const\s+isDirect\s*=\s*liveStore\.use\(/,
      "AiBrowserFloatingPiP must subscribe to liveStore direct link state",
    );
    assert.match(
      pipSrc,
      /previewFps\(activeItem\?\.hostId,\s*localHostId,\s*isDirect\)/,
      "AiBrowserFloatingPiP must pass 3rd arg isDirect to previewFps",
    );
    assert.match(
      pipSrc,
      /isProportionalScale/,
      "PipPreviewStage must accept proportional downscales (e.g. 1728x1003 <-> 960x556) without pending_abrupt_jump drops",
    );
  });

  test("virtual cursor stays persistently visible while agentWorking beyond 5.5s without breaking protected default stale predicate or zero-SVG-trail rule", () => {
    const t0 = 100_000;
    const oldCursor: BrowserCursorOverlay = {
      x: 520,
      y: 340,
      viewportW: 1280,
      viewportH: 800,
      op: "navigate",
      label: "导航中",
      at: t0,
    };

    // Existing pure default contract unchanged (false after AI_CURSOR_STALE_MS = 5500ms)
    assert.equal(AI_CURSOR_STALE_MS, 5_500);
    assert.equal(
      isAiCursorOverlayVisible({ cursor: oldCursor, ownership: "agentWorking", nowMs: t0 + AI_CURSOR_STALE_MS + 100 }),
      false,
    );

    // Persistent working mode stays true even 60s later while ownership === "agentWorking"
    assert.equal(
      isAiCursorOverlayVisible({
        cursor: oldCursor,
        ownership: "agentWorking",
        nowMs: t0 + 60_000,
        persistWhileWorking: true,
      }),
      true,
    );

    // Still strictly hidden on ownership exit ("user" / "agentHandoff") or hidden=true
    for (const own of ["user", "agentHandoff", undefined] as const) {
      assert.equal(
        isAiCursorOverlayVisible({
          cursor: oldCursor,
          ownership: own,
          nowMs: t0 + 100,
          persistWhileWorking: true,
        }),
        false,
      );
    }

    // Sibling canvas trail layer mounts cleanly alongside AiBrowserCursorOverlay in SSR
    const stageRect = { left: 0, top: 0, width: 640, height: 400, scaleX: 0.5, scaleY: 0.5 };
    const trailHtml = renderToStaticMarkup(
      React.createElement(AiBrowserCursorTrailLayer, {
        cursor: { ...oldCursor, at: Date.now() - 20_000 },
        ownership: "agentWorking",
        stageRect,
        surface: "pip",
        portalId: "ptl-aib-1",
      }),
    );
    assert.match(trailHtml, /<canvas[^>]*data-testid="aib-cursor-trail-canvas"/);

    // Pure trail waypoint ring tests
    let pts = pushCursorTrailWaypoint([], { nx: 0.2, ny: 0.2, at: 1_000, op: "move" }, 1_000);
    pts = pushCursorTrailWaypoint(pts, { nx: 0.6, ny: 0.5, fromNx: 0.2, fromNy: 0.2, at: 1_100, op: "click" }, 1_100);
    assert.equal(pts.length, 2);
    for (let i = 0; i < CURSOR_TRAIL_MAX_POINTS + 15; i += 1) {
      pts = pushCursorTrailWaypoint(pts, { nx: (i % 10) / 10, ny: 0.4, at: 1_200 + i * 20, op: "move" }, 1_200 + i * 20);
    }
    assert.ok(pts.length <= CURSOR_TRAIL_MAX_POINTS, "trail buffer must stay bounded");
    assert.ok(resolveTrailSegmentAlpha(0, 1) > resolveTrailSegmentAlpha(1200, 0.2));

    // Zero trail SVG lines in AiBrowserCursorOverlay.tsx / ai-browser.css
    const overlaySrc = readDesktop("src/components/AiBrowserCursorOverlay.tsx");
    const aibCss = readDesktop("src/styles/ai-browser.css");
    assert.doesNotMatch(overlaySrc, /aib-ghost-trail|<line\b|<circle\b/);
    assert.doesNotMatch(aibCss, /\.aib-ghost-trail\b/);

    // Verify all 4 desktop stages mount AiBrowserCursorTrailLayer
    for (const rel of [
      "src/components/AiBrowserFloatingPiP.tsx",
      "src/components/AiBrowserTabPane.tsx",
      "src/components/PortalTabPane.tsx",
      "src/components/PortalViewerModal.tsx",
    ]) {
      assert.match(readDesktop(rel), /<AiBrowserCursorTrailLayer\b/, `${rel} must mount <AiBrowserCursorTrailLayer />`);
    }
  });
});

describe("3. Real Headless Chrome rendering: persistent virtual cursor + live <canvas> trail pixels", () => {
  test("renders persistent cursor past 5.5s, paints visible pink motion trail & click ripple pixels on <canvas>, and clears immediately on ownership exit", async (t) => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser cursor & trail verification");

    // 1. Start Vite dev server on ephemeral loopback port to compile & serve our REAL React components
    const harnessVirtualUrl = "/__cursor_trail_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__cursor_trail_harness__.tsx");
    const harnessCode = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/ai-browser.css";
      import { AiBrowserCursorOverlay } from "/src/components/AiBrowserCursorOverlay.tsx";
      import { AiBrowserCursorTrailLayer } from "/src/components/AiBrowserCursorTrailLayer.tsx";

      const STAGE_RECT = { left: 0, top: 0, width: 640, height: 400, scaleX: 0.5, scaleY: 0.5 };

      function Harness() {
        const [state, setState] = useState({
          ownership: "agentWorking",
          cursor: {
            x: 160,
            y: 120,
            viewportW: 1280,
            viewportH: 800,
            op: "open",
            label: "已打开页面",
            // Intentionally 15 seconds old (> 5.5s AI_CURSOR_STALE_MS) to prove persistent rendering!
            at: Date.now() - 15_000,
          },
        });
        useEffect(() => {
          (window as any).__setCursorState = (next: any) => setState(next);
          (window as any).__harnessReady = true;
        }, []);

        return (
          <div
            id="stage-box"
            style={{
              position: "relative",
              width: "640px",
              height: "400px",
              background: "#18121e",
              overflow: "hidden",
            }}
          >
            <AiBrowserCursorTrailLayer
              cursor={state.cursor}
              ownership={state.ownership as any}
              stageRect={STAGE_RECT}
              surface="pip"
              portalId="ptl-aib-chrome-1"
              spaceId="sp-chrome-1"
              pageKey="p1"
            />
            <AiBrowserCursorOverlay
              cursor={state.cursor}
              ownership={state.ownership as any}
              stageRect={STAGE_RECT}
              surface="pip"
              portalId="ptl-aib-chrome-1"
              spaceId="sp-chrome-1"
              pageKey="p1"
              persistWhileWorking
            />
          </div>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
    `;

    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: {
        alias: {
          "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port: 0, strictPort: false },
      optimizeDeps: { noDiscovery: false },
      plugins: [
        {
          name: "herdr-cursor-trail-harness",
          enforce: "pre",
          resolveId(id) {
            if (id === harnessVirtualUrl || id === harnessResolvedId) return harnessResolvedId;
            return null;
          },
          load(id) {
            if (id === harnessResolvedId) return harnessCode;
            return null;
          },
          configureServer(server) {
            server.middlewares.use("/__harness__.html", async (_req, res) => {
              const rawHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root { --primary: #ec4899; --surface: #ffffff; --ink: #18121e; --lav: #a855f7; --syn-tag: #f472b6; --ease-out: cubic-bezier(0.22, 1, 0.36, 1); }
  html, body { margin: 0; padding: 0; background: #18121e; }
</style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="${harnessVirtualUrl}"></script>
</body>
</html>`;
              const html = await server.transformIndexHtml("/__harness__.html", rawHtml);
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            });
          },
        },
      ],
    });
    await viteServer.listen();
    t.after(async () => {
      await viteServer.close();
    });
    const addr = viteServer.httpServer!.address() as AddressInfo;
    const harnessUrl = `http://127.0.0.1:${addr.port}/__harness__.html`;

    // Reserve an ephemeral free port for Chrome CDP
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolvePort(p));
      });
      probe.on("error", rejectPort);
    });

    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-chrome-cursor-trail-"));
    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        `--remote-debugging-port=${freePort}`,
        `--user-data-dir=${userDataDir}`,
        "--window-size=800,600",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(() => {
      try {
        chrome.kill("SIGKILL");
      } catch {
        // ignore
      }
      rmSync(userDataDir, { recursive: true, force: true });
    });

    // Wait for Chrome DevTools JSON endpoint
    let wsUrl = "";
    const bootDeadline = Date.now() + 15_000;
    while (Date.now() < bootDeadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${freePort}/json/list`);
        if (resp.ok) {
          const pages = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(wsUrl, "Chrome DevTools WebSocket endpoint must come online");

    const ws = new WsClient(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", rejectOpen);
    });
    t.after(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });

    let cdpId = 0;
    const browserErrors: string[] = [];
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.method === "Runtime.exceptionThrown") {
        browserErrors.push(JSON.stringify(msg.params));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        browserErrors.push(JSON.stringify(msg.params));
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
        else p.resolve(msg.result);
      }
    });
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolveCall, rejectCall) => {
        const id = ++cdpId;
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async <T = any>(expression: string): Promise<T> => {
      const res = await cdp("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval exception: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value as T;
    };

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Page.navigate", { url: harnessUrl });

    const readyDeadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      ready = await evalJs<boolean>("Boolean(window.__harnessReady)");
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      ready,
      true,
      `React cursor + trail harness must mount cleanly in Headless Chrome (errors=${browserErrors.join("; ")})`,
    );

    // Step 1: Initial stale (>15s old) cursor in agentWorking MUST still be persistently rendered!
    const initialState = await evalJs<{
      pointerVisible: boolean;
      canvasPresent: boolean;
      pointerLeft: string;
      pointerTop: string;
      svgLineCount: number;
    }>(`(() => {
      const ptr = document.querySelector(".aib-ghost-pointer");
      const canvas = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
      const overlay = document.querySelector(".aib-ghost-layer");
      return {
        pointerVisible: Boolean(ptr && ptr.getBoundingClientRect().width > 0),
        canvasPresent: Boolean(canvas),
        pointerLeft: ptr ? getComputedStyle(ptr).left : "",
        pointerTop: ptr ? getComputedStyle(ptr).top : "",
        svgLineCount: overlay ? overlay.querySelectorAll("line, circle").length : -1,
      };
    })()`);
    assert.equal(initialState.pointerVisible, true, "virtual cursor with 15s-old timestamp must stay visible during agentWorking");
    assert.equal(initialState.canvasPresent, true, "sibling <canvas> trail layer must be mounted");
    assert.equal(initialState.svgLineCount, 0, "AiBrowserCursorOverlay must contain zero SVG <line>/<circle> elements");

    // Step 2: Drive multi-step AI cursor trajectory + click ripple -> verify non-zero painted pink pixels along trail!
    const trailMetrics = await evalJs<{
      nonTransparentPixels: number;
      pinkPixels: number;
      midSegmentPinkPixels: number;
      dataPoints: number;
      pointerCount: number;
    }>(`(async () => {
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const now = Date.now();
      window.__setCursorState({
        ownership: "agentWorking",
        cursor: { x: 240, y: 160, viewportW: 1280, viewportH: 800, op: "move", label: "移动", at: now + 10 },
      });
      await waitFrames();
      window.__setCursorState({
        ownership: "agentWorking",
        cursor: { x: 640, y: 360, viewportW: 1280, viewportH: 800, op: "move", label: "定位按钮", at: now + 40 },
      });
      await waitFrames();
      window.__setCursorState({
        ownership: "agentWorking",
        cursor: { x: 960, y: 560, fromX: 640, fromY: 360, viewportW: 1280, viewportH: 800, op: "click", label: "点击提交", at: now + 80 },
      });
      await waitFrames();

      const canvas = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
      const ctx = canvas.getContext("2d");
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const dpr = canvas.width / 640;
      let nonTransparentPixels = 0;
      let pinkPixels = 0;
      let midSegmentPinkPixels = 0;
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const idx = (y * canvas.width + x) * 4;
          const r = img.data[idx];
          const g = img.data[idx + 1];
          const b = img.data[idx + 2];
          const a = img.data[idx + 3];
          if (a > 12) {
            nonTransparentPixels += 1;
            if (r > 150 && r > g + 40 && b > 60) {
              pinkPixels += 1;
              const cssX = x / dpr;
              const cssY = y / dpr;
              // Mid-trail region between (120,80) -> (320,180) -> (480,280)
              if (cssX >= 150 && cssX <= 430 && cssY >= 95 && cssY <= 260) {
                midSegmentPinkPixels += 1;
              }
            }
          }
        }
      }
      return {
        nonTransparentPixels,
        pinkPixels,
        midSegmentPinkPixels,
        dataPoints: Number(canvas.getAttribute("data-points") || "0"),
        pointerCount: document.querySelectorAll(".aib-ghost-pointer").length,
      };
    })()`);

    assert.equal(trailMetrics.pointerCount, 1, "virtual cursor pointer must remain rendered");
    assert.ok(trailMetrics.dataPoints >= 3, `expected >= 3 recorded trail waypoints, got ${trailMetrics.dataPoints}`);
    assert.ok(
      trailMetrics.pinkPixels > 80,
      `expected visible painted pink trail + ripple pixels on <canvas>, got ${trailMetrics.pinkPixels}`,
    );
    assert.ok(
      trailMetrics.midSegmentPinkPixels > 20,
      `expected continuous visible motion trail pixels along mid-path segment, got ${trailMetrics.midSegmentPinkPixels}`,
    );

    // Step 3: Ownership exits to "user" -> BOTH pointer overlay AND <canvas> trail layer unmount immediately!
    const afterUserExit = await evalJs<{ pointerCount: number; canvasCount: number }>(`(async () => {
      window.__setCursorState({
        ownership: "user",
        cursor: { x: 960, y: 560, viewportW: 1280, viewportH: 800, op: "click", at: Date.now() },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        pointerCount: document.querySelectorAll(".aib-ghost-pointer").length,
        canvasCount: document.querySelectorAll('[data-testid="aib-cursor-trail-canvas"]').length,
      };
    })()`);
    assert.equal(afterUserExit.pointerCount, 0, "user ownership must immediately hide virtual cursor");
    assert.equal(afterUserExit.canvasCount, 0, "user ownership must immediately unmount canvas trail layer");
  });
});
