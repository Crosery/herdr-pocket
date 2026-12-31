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
const ts = desktopRequire("typescript") as typeof import("typescript");
const vite = desktopRequire("vite") as typeof import("vite");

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
  CURSOR_TRAIL_HOLD_MS,
  CURSOR_TRAIL_MAX_POINTS,
  CURSOR_TRAIL_RESTING_FLOOR,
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

    // 4. User manually clicks #1 (capturing baseline {1: 10_000, 2: 12_000}) -> stays on #1!
    const manualStay = resolveAutoFocusFloatingPipItem({
      items: [sp2NewAction, sp1],
      prevActiveId: "ptl-aib-2",
      userSelectedId: "ptl-aib-1",
      manualActionBaselines: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(manualStay?.id, "ptl-aib-1", "manual pill click on #1 must be respected");

    // 5. Legacy fallback (caller passes ONLY manualSelectAt without baselines): older AI event <= manualSelectAt stays on #1
    const sp2BeforeManual = { ...sp2Initial, aiBrowserLastActionAt: 14_000 };
    const stillManualLegacy = resolveAutoFocusFloatingPipItem({
      items: [sp2BeforeManual, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: "ptl-aib-1",
      manualSelectAt: 15_000,
      prevActionAtById: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
    });
    assert.equal(stillManualLegacy?.id, "ptl-aib-1", "legacy manualSelectAt without baselines must still block older actions");

    // 6. Strictly NEWER AI cursor action on #2 AFTER manual click (18_000 > baseline 12_000) -> auto-switches to #2!
    const sp2AfterManual = {
      ...sp2Initial,
      aiBrowserLastActionAt: 18_000,
      aiBrowserCursor: { x: 400, y: 260, viewportW: 1280, viewportH: 800, op: "click", at: 18_000 },
    };
    const autoAfterManual = resolveAutoFocusFloatingPipItem({
      items: [sp2AfterManual, sp1],
      prevActiveId: "ptl-aib-1",
      userSelectedId: "ptl-aib-1",
      manualActionBaselines: { "ptl-aib-1": 10_000, "ptl-aib-2": 12_000 },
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

  test("P0 regression: ±24h and ±1y cross-host clock skew never breaks #1 -> #2 manual-override auto-focus", () => {
    const DAY_MS = 24 * 60 * 60 * 1_000;
    const YEAR_MS = 365 * DAY_MS;
    const viewerNow = 1_760_000_000_000;

    for (const skewMs of [-DAY_MS, DAY_MS, -YEAR_MS, YEAR_MS]) {
      const hostBase = viewerNow + skewMs;
      const sp1 = makeSpacePortal("ptl-aib-1", {
        hostId: "host-skewed",
        createdAt: hostBase,
        updatedAt: hostBase + 10_000,
        aiBrowserLastActionAt: hostBase + 10_000,
      });
      const sp2 = makeSpacePortal("ptl-aib-2", {
        hostId: "host-skewed",
        createdAt: hostBase + 1_000,
        updatedAt: hostBase + 12_000,
        aiBrowserLastActionAt: hostBase + 12_000,
      });

      const baselines = {
        "ptl-aib-1": getFloatingPipAiActionAt(sp1),
        "ptl-aib-2": getFloatingPipAiActionAt(sp2),
      };

      // Even if a caller passes local viewer `manualSelectAt: viewerNow` alongside `manualActionBaselines`,
      // unchanged #2 stays pinned on user-selected #1 (including when host is +24h/+1y ahead of viewer!).
      const pinned = resolveAutoFocusFloatingPipItem({
        items: [sp2, sp1],
        prevActiveId: "ptl-aib-2",
        userSelectedId: "ptl-aib-1",
        manualSelectAt: viewerNow,
        manualActionBaselines: baselines,
        prevActionAtById: baselines,
        getOwnership: (it) => it.aiBrowserOwnership,
        getActionAt: getFloatingPipAiActionAt,
        getHostId: (it) => it.hostId,
      });
      assert.equal(pinned?.id, "ptl-aib-1", `skew=${skewMs}ms: unchanged #2 must keep manual pin on #1`);

      // Now #2 receives a genuinely NEW AI click (+500ms on its own remote clock, still -24h/-1y behind viewer!).
      const sp2Next = {
        ...sp2,
        updatedAt: hostBase + 12_500,
        aiBrowserLastActionAt: hostBase + 12_500,
      };
      const switched = resolveAutoFocusFloatingPipItem({
        items: [sp2Next, sp1],
        prevActiveId: "ptl-aib-1",
        userSelectedId: "ptl-aib-1",
        manualSelectAt: viewerNow,
        manualActionBaselines: baselines,
        prevActionAtById: baselines,
        getOwnership: (it) => it.aiBrowserOwnership,
        getActionAt: getFloatingPipAiActionAt,
        getHostId: (it) => it.hostId,
      });
      assert.equal(switched?.id, "ptl-aib-2", `skew=${skewMs}ms: newer remote action on #2 must auto-switch #1 -> #2`);

      // Brand-new space #3 (not present in baselines -> watermark defaults to 0) opens on skewed host -> auto-focuses #3!
      const sp3Opened = makeSpacePortal("ptl-aib-3", {
        hostId: "host-skewed",
        createdAt: hostBase + 13_000,
        updatedAt: hostBase + 13_000,
        aiBrowserLastActionAt: hostBase + 13_000,
      });
      const switchedTo3 = resolveAutoFocusFloatingPipItem({
        items: [sp3Opened, sp2, sp1],
        prevActiveId: "ptl-aib-1",
        userSelectedId: "ptl-aib-1",
        manualSelectAt: viewerNow,
        manualActionBaselines: baselines,
        prevActionAtById: baselines,
        getOwnership: (it) => it.aiBrowserOwnership,
        getActionAt: getFloatingPipAiActionAt,
        getHostId: (it) => it.hostId,
      });
      assert.equal(switchedTo3?.id, "ptl-aib-3", `skew=${skewMs}ms: unseen new space #3 must auto-focus`);
    }

    // Two DIFFERENT hosts skewed 24h apart: #1 on local host (viewerNow), #2 on lagging remote host (viewerNow - 24h)
    const hostA1 = makeSpacePortal("ptl-aib-hostA", {
      hostId: "host-a",
      aiBrowserLastActionAt: viewerNow + 10_000,
    });
    const hostB2Before = makeSpacePortal("ptl-aib-hostB", {
      hostId: "host-b",
      aiBrowserLastActionAt: viewerNow - DAY_MS + 10_000,
    });
    const crossHostBaselines = {
      "ptl-aib-hostA": getFloatingPipAiActionAt(hostA1),
      "ptl-aib-hostB": getFloatingPipAiActionAt(hostB2Before),
    };
    const hostB2After = {
      ...hostB2Before,
      aiBrowserLastActionAt: viewerNow - DAY_MS + 11_000,
    };
    const crossHostSwitch = resolveAutoFocusFloatingPipItem({
      items: [hostB2After, hostA1],
      prevActiveId: "ptl-aib-hostA",
      userSelectedId: "ptl-aib-hostA",
      manualActionBaselines: crossHostBaselines,
      prevActionAtById: crossHostBaselines,
      getOwnership: (it) => it.aiBrowserOwnership,
      getActionAt: getFloatingPipAiActionAt,
      getHostId: (it) => it.hostId,
    });
    assert.equal(
      crossHostSwitch?.id,
      "ptl-aib-hostB",
      "remote host B lagging 24h behind host A must still auto-focus on genuinely new action",
    );

    // AiBrowserFloatingPiP must use clock-skew-immune manualSelectionBaselines without passing local viewer Date.now() as manualSelectAt
    const pipSrc = readDesktop("src/components/AiBrowserFloatingPiP.tsx");
    assert.match(pipSrc, /manualSelectionBaselines/);
    assert.match(pipSrc, /manualActionBaselines:\s*manualSelectionBaselines/);
    assert.doesNotMatch(pipSrc, /setManualSelectAt\(Date\.now\(\)\)/);

    // Seeded 200-run adversarial cross-host clock-skew storm (±1 year, random frame churn, manual pins, new actions)
    let seed = 0x517cc1b7;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    for (let i = 0; i < 200; i += 1) {
      const skewA = Math.floor((nextRand() * 2 - 1) * YEAR_MS);
      const skewB = i % 2 === 0 ? skewA : Math.floor((nextRand() * 2 - 1) * YEAR_MS);
      const sameHost = i % 2 === 0;
      const hostA = sameHost ? "host-shared" : `host-a-${i}`;
      const hostB = sameHost ? "host-shared" : `host-b-${i}`;
      const tA = viewerNow + skewA;
      const tB = sameHost ? tA + Math.floor(nextRand() * 5_000) : viewerNow + skewB;
      const p1 = makeSpacePortal("sp-1", { hostId: hostA, aiBrowserLastActionAt: tA, updatedAt: tA });
      const p2 = makeSpacePortal("sp-2", { hostId: hostB, aiBrowserLastActionAt: tB, updatedAt: tB });
      const base = { "sp-1": tA, "sp-2": tB };

      // Pure frame churn (huge updatedAt jump, unchanged aiBrowserLastActionAt) MUST keep manual pin on sp-1
      const churnRes = resolveAutoFocusFloatingPipItem({
        items: [{ ...p2, updatedAt: tB + 999_999 }, p1],
        prevActiveId: "sp-1",
        userSelectedId: "sp-1",
        manualSelectAt: viewerNow,
        manualActionBaselines: base,
        prevActionAtById: base,
        getOwnership: (it) => it.aiBrowserOwnership,
        getActionAt: getFloatingPipAiActionAt,
        getHostId: (it) => it.hostId,
      });
      assert.equal(churnRes?.id, "sp-1", `iter ${i}: frame churn must not override manual pin`);

      // Genuine new AI action on sp-2 (+1..500ms on sp-2's own host clock) MUST switch to sp-2
      const nextTB = sameHost ? Math.max(tA, tB) + 1 + Math.floor(nextRand() * 500) : tB + 1 + Math.floor(nextRand() * 500);
      const actionRes = resolveAutoFocusFloatingPipItem({
        items: [{ ...p2, aiBrowserLastActionAt: nextTB, updatedAt: nextTB }, p1],
        prevActiveId: "sp-1",
        userSelectedId: "sp-1",
        manualSelectAt: viewerNow,
        manualActionBaselines: base,
        prevActionAtById: base,
        getOwnership: (it) => it.aiBrowserOwnership,
        getActionAt: getFloatingPipAiActionAt,
        getHostId: (it) => it.hostId,
      });
      assert.equal(actionRes?.id, "sp-2", `iter ${i}: genuine new action on sp-2 must auto-switch despite skew`);
    }
  });

  test("P1 regression: PureAssistantStage inline expanded browser wires #1/#2 switcher pills & clock-skew-immune auto-follow", () => {
    const stageSrc = readDesktop("src/components/PureAssistantStage.tsx");
    assert.match(stageSrc, /orderFloatingPipSpacePills/);
    assert.match(stageSrc, /resolveAutoFocusFloatingPipItem/);
    assert.match(stageSrc, /manualActionBaselines:\s*inlineManualBaselines/);
    assert.match(stageSrc, /data-testid="assistant-inline-browser-spaces"/);
    assert.match(stageSrc, /data-testid=\{`assistant-inline-space-pill-\$\{idx \+ 1\}`\}/);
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

    // Pure trail waypoint ring tests: must survive 8s+ LLM thinking gaps while agentWorking & stay bounded!
    let pts = pushCursorTrailWaypoint([], { nx: 0.2, ny: 0.2, at: 1_000, op: "move" }, 1_000);
    pts = pushCursorTrailWaypoint(pts, { nx: 0.6, ny: 0.5, fromNx: 0.2, fromNy: 0.2, at: 1_100, op: "click" }, 1_100);
    assert.equal(pts.length, 2);
    // Simulate an 8-second LLM thinking pause (> 2.4s CURSOR_TRAIL_HOLD_MS): prior waypoints MUST remain retained!
    pts = pushCursorTrailWaypoint(pts, { nx: 0.8, ny: 0.7, at: 1_100 + 8_000, op: "click" }, 1_100 + 8_000);
    assert.equal(pts.length, 3, "8s LLM thinking gap must not erase recent trail polyline while agentWorking");
    for (let i = 0; i < CURSOR_TRAIL_MAX_POINTS + 15; i += 1) {
      pts = pushCursorTrailWaypoint(pts, { nx: (i % 10) / 10, ny: 0.4, at: 10_000 + i * 20, op: "move" }, 10_000 + i * 20);
    }
    assert.ok(pts.length <= CURSOR_TRAIL_MAX_POINTS, "trail buffer must stay bounded");
    assert.ok(resolveTrailSegmentAlpha(0, 1) > resolveTrailSegmentAlpha(1200, 0.2));
    assert.ok(
      resolveTrailSegmentAlpha(CURSOR_TRAIL_HOLD_MS + 6_000, 1.0) >= CURSOR_TRAIL_RESTING_FLOOR - 1e-6,
      "trail segment alpha must settle to calm resting visibility instead of vanishing at 2.4s",
    );
    assert.equal(
      resolveTrailSegmentAlpha(CURSOR_TRAIL_HOLD_MS + 6_000, 1.0, false),
      0,
      "non-persistent trail mode must still fade to 0 after hold window",
    );

    // React 19 pure render guardrail: AiBrowserCursorTrailLayer must NOT mutate or read .current inside render body
    const trailSrc = readDesktop("src/components/AiBrowserCursorTrailLayer.tsx");
    const compBody = trailSrc.slice(trailSrc.indexOf("export function AiBrowserCursorTrailLayer("));
    const beforeEffect = compBody.slice(0, compBody.indexOf("useIsomorphicLayoutEffect("));
    const afterEffect = compBody.slice(compBody.indexOf("if (!activeWorking)"));
    assert.doesNotMatch(
      beforeEffect,
      /\.current\b/,
      "AiBrowserCursorTrailLayer must not read or mutate ref.current in render body before layout effect",
    );
    assert.doesNotMatch(
      afterEffect,
      /\.current\b/,
      "AiBrowserCursorTrailLayer JSX must not read ref.current during render",
    );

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
  test("renders persistent cursor past 5.5s, keeps calm trail across 8s thinking gap under React 19 StrictMode, clears on URL/space/ownership exit", async (t) => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser cursor & trail verification");

    // 1. Start Vite dev server on genuine ephemeral loopback port with isolated cacheDir
    const vitePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolvePort(p));
      });
      probe.on("error", rejectPort);
    });
    const viteCacheDir = mkdtempSync(path.join(tmpdir(), "hp-vite-cursor-trail-"));
    t.after(() => {
      rmSync(viteCacheDir, { recursive: true, force: true });
    });

    const harnessVirtualUrl = "/__cursor_trail_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__cursor_trail_harness__.tsx");
    const harnessCode = `
      import React, { StrictMode, useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/ai-browser.css";
      import { AiBrowserCursorOverlay } from "/src/components/AiBrowserCursorOverlay.tsx";
      import { AiBrowserCursorTrailLayer } from "/src/components/AiBrowserCursorTrailLayer.tsx";

      const STAGE_RECT = { left: 0, top: 0, width: 640, height: 400, scaleX: 0.5, scaleY: 0.5 };

      function Harness() {
        const [state, setState] = useState({
          ownership: "agentWorking",
          portalId: "ptl-aib-chrome-1",
          spaceId: "sp-chrome-1",
          pageKey: "p1",
          pageUrl: "https://example.com/page-a",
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
          (window as any).__setCursorState = (next: any) => setState((prev) => ({ ...prev, ...next }));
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
              portalId={state.portalId}
              spaceId={state.spaceId}
              pageKey={state.pageKey}
              pageUrl={state.pageUrl}
            />
            <AiBrowserCursorOverlay
              cursor={state.cursor}
              ownership={state.ownership as any}
              stageRect={STAGE_RECT}
              surface="pip"
              portalId={state.portalId}
              spaceId={state.spaceId}
              pageKey={state.pageKey}
              persistWhileWorking
            />
          </div>
        );
      }

      createRoot(document.getElementById("root")!).render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
    `;

    const desktopNodeModules = path.resolve(path.dirname(DESKTOP_PKG_PATH), "node_modules");
    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: {
        alias: {
          "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
          react: path.join(desktopNodeModules, "react"),
          "react-dom": path.join(desktopNodeModules, "react-dom"),
          "lucide-react": path.join(desktopNodeModules, "lucide-react"),
        },
      },
      server: {
        host: "127.0.0.1",
        port: vitePort,
        strictPort: true,
        fs: { allow: [REPO_ROOT, path.dirname(DESKTOP_PKG_PATH)] },
      },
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
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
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

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener("error", () => rejectOpen(new Error("CDP WebSocket open failed")), { once: true });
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
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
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

    // Step 2b: Simulate an 8-second LLM thinking gap (+8000ms past 2.4s hold): calm resting trail MUST remain painted!
    const after8sThinking = await evalJs<{
      midSegmentPinkPixels: number;
      dataPoints: number;
      pointerCount: number;
    }>(`(async () => {
      const realNow = Date.now.bind(Date);
      Date.now = () => realNow() + 8000;
      try {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
        const canvas = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
        const ctx = canvas.getContext("2d");
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const dpr = canvas.width / 640;
        let midSegmentPinkPixels = 0;
        for (let y = 0; y < canvas.height; y += 1) {
          for (let x = 0; x < canvas.width; x += 1) {
            const idx = (y * canvas.width + x) * 4;
            const r = img.data[idx];
            const g = img.data[idx + 1];
            const b = img.data[idx + 2];
            const a = img.data[idx + 3];
            if (a > 12 && r > 150 && r > g + 40 && b > 60) {
              const cssX = x / dpr;
              const cssY = y / dpr;
              if (cssX >= 150 && cssX <= 430 && cssY >= 95 && cssY <= 260) {
                midSegmentPinkPixels += 1;
              }
            }
          }
        }
        return {
          midSegmentPinkPixels,
          dataPoints: Number(canvas.getAttribute("data-points") || "0"),
          pointerCount: document.querySelectorAll(".aib-ghost-pointer").length,
        };
      } finally {
        Date.now = realNow;
      }
    })()`);
    assert.equal(after8sThinking.pointerCount, 1, "pointer must remain visible during 8s thinking gap");
    assert.ok(after8sThinking.dataPoints >= 3, "8s thinking gap must preserve bounded trail waypoints");
    assert.ok(
      after8sThinking.midSegmentPinkPixels > 20,
      `expected resting trail pixels to stay painted across 8s thinking gap, got ${after8sThinking.midSegmentPinkPixels}`,
    );

    // Step 2c: Page URL navigation resets trail cleanly (same pageKey="p1", new pageUrl)
    const afterUrlChange = await evalJs<{ dataPoints: number; midSegmentPinkPixels: number }>(`(async () => {
      window.__setCursorState({
        pageUrl: "https://example.com/page-b",
        cursor: { x: 100, y: 100, viewportW: 1280, viewportH: 800, op: "navigate", label: "新页面", at: Date.now() + 200 },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const canvas = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
      const ctx = canvas.getContext("2d");
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const dpr = canvas.width / 640;
      let midSegmentPinkPixels = 0;
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const idx = (y * canvas.width + x) * 4;
          if (img.data[idx + 3] > 12 && img.data[idx] > 150 && img.data[idx] > img.data[idx + 1] + 40) {
            const cssX = x / dpr;
            const cssY = y / dpr;
            if (cssX >= 150 && cssX <= 430 && cssY >= 95 && cssY <= 260) midSegmentPinkPixels += 1;
          }
        }
      }
      return { dataPoints: Number(canvas.getAttribute("data-points") || "0"), midSegmentPinkPixels };
    })()`);
    assert.equal(afterUrlChange.dataPoints, 1, "URL change must reset trail buffer to single new waypoint");
    assert.equal(afterUrlChange.midSegmentPinkPixels, 0, "URL change must clear previous page's mid-path trail pixels");

    // Step 2d: Space switch (new spaceId/portalId) builds fresh trail then clears cleanly on switch!
    const afterSpaceSwitch = await evalJs<{ beforePoints: number; afterPoints: number; midSegmentPinkPixels: number }>(`(async () => {
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const now = Date.now();
      window.__setCursorState({
        cursor: { x: 640, y: 360, viewportW: 1280, viewportH: 800, op: "move", label: "移动", at: now + 220 },
      });
      await waitFrames();
      window.__setCursorState({
        cursor: { x: 960, y: 560, viewportW: 1280, viewportH: 800, op: "click", label: "点击", at: now + 250 },
      });
      await waitFrames();
      const canvasBefore = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
      const beforePoints = Number(canvasBefore.getAttribute("data-points") || "0");

      window.__setCursorState({
        portalId: "ptl-aib-chrome-2",
        spaceId: "sp-chrome-2",
        cursor: { x: 100, y: 100, viewportW: 1280, viewportH: 800, op: "open", label: "空间2", at: now + 280 },
      });
      await waitFrames();
      const canvas = document.querySelector('[data-testid="aib-cursor-trail-canvas"]');
      const ctx = canvas.getContext("2d");
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const dpr = canvas.width / 640;
      let midSegmentPinkPixels = 0;
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const idx = (y * canvas.width + x) * 4;
          if (img.data[idx + 3] > 12 && img.data[idx] > 150 && img.data[idx] > img.data[idx + 1] + 40) {
            const cssX = x / dpr;
            const cssY = y / dpr;
            if (cssX >= 150 && cssX <= 430 && cssY >= 95 && cssY <= 260) midSegmentPinkPixels += 1;
          }
        }
      }
      return {
        beforePoints,
        afterPoints: Number(canvas.getAttribute("data-points") || "0"),
        midSegmentPinkPixels,
      };
    })()`);
    assert.ok(afterSpaceSwitch.beforePoints >= 3, "space 1 should have accumulated >= 3 trail points before switch");
    assert.equal(afterSpaceSwitch.afterPoints, 1, "space switch must reset trail buffer to single new waypoint");
    assert.equal(afterSpaceSwitch.midSegmentPinkPixels, 0, "space switch must clear previous space's mid-path trail pixels");

    // Step 3: Ownership exits to "agentHandoff" and "user" -> BOTH pointer overlay AND <canvas> trail layer unmount immediately!
    const afterHandoffExit = await evalJs<{ pointerCount: number; canvasCount: number }>(`(async () => {
      window.__setCursorState({
        ownership: "agentHandoff",
        cursor: { x: 960, y: 560, viewportW: 1280, viewportH: 800, op: "click", at: Date.now() + 300 },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        pointerCount: document.querySelectorAll(".aib-ghost-pointer").length,
        canvasCount: document.querySelectorAll('[data-testid="aib-cursor-trail-canvas"]').length,
      };
    })()`);
    assert.equal(afterHandoffExit.pointerCount, 0, "agentHandoff must immediately hide virtual cursor");
    assert.equal(afterHandoffExit.canvasCount, 0, "agentHandoff must immediately unmount canvas trail layer");

    const afterUserExit = await evalJs<{ pointerCount: number; canvasCount: number }>(`(async () => {
      window.__setCursorState({
        ownership: "user",
        cursor: { x: 960, y: 560, viewportW: 1280, viewportH: 800, op: "click", at: Date.now() + 400 },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        pointerCount: document.querySelectorAll(".aib-ghost-pointer").length,
        canvasCount: document.querySelectorAll('[data-testid="aib-cursor-trail-canvas"]').length,
      };
    })()`);
    assert.equal(afterUserExit.pointerCount, 0, "user ownership must immediately hide virtual cursor");
    assert.equal(afterUserExit.canvasCount, 0, "user ownership must immediately unmount canvas trail layer");
    assert.deepEqual(browserErrors, [], "React 19 StrictMode cursor + trail harness must produce zero console/runtime errors");
  });
});
