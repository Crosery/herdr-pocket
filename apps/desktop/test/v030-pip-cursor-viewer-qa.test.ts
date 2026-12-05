/**
 * Permanent deterministic regression & adversarial QA suite for v0.3.0:
 *  1. Floating Upper-Right PiP default (`isDocked = false`, `.is-below-head`), smart landscape/portrait
 *     sizing, unified OpenCU `computerUse` selection/scoping/controls, and 3-pane -> 2-pane stale
 *     `activeTab.agentKey` non-leak + 3,000-step multi-host chaos fuzz
 *  2. Smooth animated Virtual Mouse Cursor with ZERO trail lines (`.aib-ghost-trail` / drag polylines
 *     completely removed), tactile click/dblclick press-bounce + concentric ripples, cross-host cursor
 *     clock-skew normalization (`portalClient.ts`), and `PortalTabPane` / `PortalViewerModal` Computer Use
 *     cursor + controls + `Daily-AC/opencu` MIT attribution
 *  3. Multi-image Chat gallery sliver fix (`image-43.png`): deduplication, solo/pair/gallery adaptive
 *     grids, >8 folding (`7 + "+N 张"` / `"收起 (共 N 张)"`), and hover filename pills
 *  4. CodeViewer (`softWrap` scroll perf & token memoization, `highlightStartLine` non-snap-back,
 *     Find match index preservation, CRLF `\r` stripping, macOS Web/H5 `Meta||Ctrl` Find),
 *     `shellStore` Escape-vs-pointerdown Hub dismiss, `shortcuts.ts` macOS Web/H5 `IS_MAC` detection,
 *     `shell.css` `.cmd-hint` z-index above `.aib-pip`, and `App.tsx` startup native + CDP cookie sync
 *
 * Run standalone from repository root OR via `pnpm --dir apps/desktop test`:
 *   node --test apps/desktop/test/v030-pip-cursor-viewer-qa.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserCursorOverlay, PortalItem } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) {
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
    // fall back to local package.json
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
      return { url: "herdr-v030-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v030-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v030-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-v030-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-v030-stub:")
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
    if (url === "herdr-v030-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v030-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-v030-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-v030-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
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

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  COMPUTER_USE_UPSTREAM_REPO,
  formatComputerUseModeLabel,
  matchesFloatingAgentScope,
  selectFloatingAiBrowserItems,
} = await import("../src/lib/aiBrowserPip.ts");
const { AiBrowserFloatingPiP } = await import("../src/components/AiBrowserFloatingPiP.tsx");
const {
  AI_CURSOR_STALE_MS,
  AiBrowserCursorOverlay,
  classifyCursorOp,
  isAiCursorOverlayVisible,
  projectCursorToStage,
} = await import("../src/components/AiBrowserCursorOverlay.tsx");
const {
  ingestPortalStreamEvent,
  normalizePortalCursorClock,
  portalStore,
  resetPortalClientStateForTest,
} = await import("../src/lib/portalClient.ts");
const { PortalTabPane } = await import("../src/components/PortalTabPane.tsx");
const { ToastProvider, overlayStore } = await import("../src/components/PocketUI.tsx");
const {
  CHAT_IMG_GALLERY_FOLD_LIMIT,
  CHAT_IMG_GALLERY_VISIBLE_WHEN_FOLDED,
  InlineImageStrip,
  prepareInlineImageStripTargets,
} = await import("../src/components/ChatTimeline.tsx");
const {
  isCodeViewerModShortcut,
  normalizeCodeViewerLines,
} = await import("../src/components/VirtualizedCodeViewer.tsx");
const { searchCodeLines } = await import("../src/lib/codeViewerModel.ts");
const {
  closeBrowserHub,
  openBrowserHub,
  resetBrowserHubDismissGuardForTest,
  shellStore,
  toggleBrowserHub,
} = await import("../src/shell/shellStore.ts");
const { detectIsMac } = await import("../src/shell/shortcuts.ts");

function readDesktopFile(relPath: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, relPath), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function assertCleanPocketHtml(html: string, label: string): void {
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false, `${label} must contain zero emojis`);
  assert.equal(/<select\b(?![^>]*aria-hidden="true")/i.test(html), false, `${label} must not render raw <select>`);
  assert.equal(
    /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i.test(html),
    false,
    `${label} must not render native OS checkbox/radio/range/color/date`,
  );
}

function makeCuPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-cu-sess-1",
    hostId: "host-mac",
    agentKey: "host-mac/hc:t1",
    kind: "window",
    title: "macOS 桌面操作",
    canInteract: true,
    width: 1280,
    height: 800,
    computerUse: {
      sessionId: "sess-1",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "Notes",
      statusText: "正在操作备忘录",
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeAiBrowserPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-aib-ai-1",
    hostId: "host-mac",
    agentKey: "host-mac/hc:t1",
    kind: "browser",
    title: "AI 调研",
    url: "https://docs.example.com/guide",
    canInteract: true,
    aiBrowserSpaceId: "ai-1",
    aiBrowserOwnership: "agentWorking",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function resetStores(): void {
  resetPortalClientStateForTest();
  resetBrowserHubDismissGuardForTest();
  overlayStore.set({ open: 0 });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelBySpace: {},
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    settingsSubTab: null,
    palette: false,
    peek: null,
    browserHubOpen: false,
    recoveryOpen: false,
  });
}

afterEach(() => {
  resetStores();
});

// ===========================================================================
// 1. Floating Upper-Right PiP Default, OpenCU Computer Use & 3-Pane Split Fix
// ===========================================================================

describe("1. Floating Upper-Right PiP, OpenCU Computer Use unification & 3-pane split non-leak", () => {
  test("AiBrowserFloatingPiP defaults to floating upper-right (isDocked=false, .is-below-head) and unifies AI Browser + OpenCU Computer Use", () => {
    const pipTsx = readDesktopFile("src/components/AiBrowserFloatingPiP.tsx");
    const pipCss = readDesktopFile("src/styles/ai-browser-pip.css");
    assert.match(pipTsx, /\bconst\s+isDocked\s*=\s*false\s*;/);
    // Protected CSS invariants stay intact
    assert.match(pipCss, /\.aib-pip\.is-docked\s*\{[\s\S]*?position:\s*relative;/);
    assert.match(pipCss, /\.aib-pip\.is-docked\s*\{[\s\S]*?flex:\s*0\s+0\s+auto;/);
    assert.match(pipCss, /\.aib-pip\.is-below-head\s*\{[\s\S]*?top:\s*38px;/);
    assert.match(pipCss, /\.aib-pip\.is-stopped\b/);

    // A) AI Browser SSR: floating upper-right 352x248, NOT docked
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeAiBrowserPortal({ agentKey: undefined }),
        at: 1_000,
      },
      "host-mac",
    );
    const aibHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(aibHtml, /data-layout="floating"/);
    assert.match(aibHtml, /class="[^"]*aib-pip[^"]*is-below-head/);
    assert.doesNotMatch(aibHtml, /class="[^"]*is-docked/);
    assert.match(aibHtml, /width:352px/);
    assert.match(aibHtml, /height:248px/);
    assert.match(aibHtml, /展开标签/);
    assertCleanPocketHtml(aibHtml, "AI Browser Floating PiP");

    // B) OpenCU macOS background with consentPending
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          agentKey: undefined,
          computerUse: {
            sessionId: "sess-mac",
            platform: "macos",
            mode: "background",
            ownership: "agentWorking",
            targetApp: "Safari",
            consentPending: {
              app: "System Settings",
              windowTitle: "Privacy",
              requiresMove: true,
              expiresAt: Date.now() + 30_000,
            },
          },
        }),
        at: 2_000,
      },
      "host-mac",
    );
    const cuMacHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(cuMacHtml, /data-kind="computer-use"/);
    assert.match(cuMacHtml, /data-layout="floating"/);
    assert.match(cuMacHtml, /macOS 后台/);
    assert.match(cuMacHtml, /Safari/);
    assert.match(cuMacHtml, /等待授权 · System Settings/);
    assert.match(cuMacHtml, /接管/);
    assert.match(cuMacHtml, /停止/);
    assert.match(cuMacHtml, /展开/);
    assertCleanPocketHtml(cuMacHtml, "OpenCU macOS PiP");

    // C) OpenCU Android portrait stoppedByPerson: 224x400 portrait + rose .is-stopped
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-android-1",
          agentKey: undefined,
          width: 720,
          height: 1560,
          computerUse: {
            sessionId: "sess-android",
            platform: "android",
            mode: "agent-desktop",
            ownership: "stoppedByPerson",
            targetApp: "WeChat",
            stopCode: "STOPPED_BY_PERSON",
          },
        }),
        at: 3_000,
      },
      "host-mac",
    );
    const cuAndroidHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(cuAndroidHtml, /class="[^"]*is-stopped/);
    assert.match(cuAndroidHtml, /class="[^"]*is-portrait/);
    assert.match(cuAndroidHtml, /width:224px/);
    assert.match(cuAndroidHtml, /height:400px/);
    assert.match(cuAndroidHtml, /Android 虚拟屏/);
    assert.match(cuAndroidHtml, /已紧急停止/);
    assert.match(cuAndroidHtml, /交还 AI/);
    assertCleanPocketHtml(cuAndroidHtml, "OpenCU Android Portrait PiP");

    // Platform/mode helper coverage across all 4 OSes
    assert.equal(formatComputerUseModeLabel("macos", "background"), "macOS 后台");
    assert.equal(formatComputerUseModeLabel("macos", "agent-desktop"), "macOS 虚拟桌面");
    assert.equal(formatComputerUseModeLabel("windows", "agent-desktop"), "Windows 虚拟桌面");
    assert.equal(formatComputerUseModeLabel("linux", "foreground"), "Linux X11");
    assert.equal(formatComputerUseModeLabel("android", "agent-desktop"), "Android 虚拟屏");
  });

  test("selectFloatingAiBrowserItems surfaces OpenCU across all 4 ownerships, excludes visible portal leaf, and fixes 3-pane -> 2-pane stale activeTab.agentKey leak", () => {
    const cuWorking = makeCuPortal({ id: "ptl-cu-w", agentKey: "host-a/hc:agentA" });
    const cuHandoff = makeCuPortal({
      id: "ptl-cu-h",
      hostId: "host-b",
      agentKey: "host-b/hc:agentZ",
      computerUse: { sessionId: "s-h", platform: "windows", mode: "agent-desktop", ownership: "agentHandoff" },
    });
    const cuUser = makeCuPortal({
      id: "ptl-cu-u",
      hostId: "host-a",
      agentKey: "host-a/hc:agentB",
      computerUse: { sessionId: "s-u", platform: "linux", mode: "foreground", ownership: "user" },
    });
    const cuStopped = makeCuPortal({
      id: "ptl-cu-s",
      hostId: "host-a",
      agentKey: "host-a/hc:agentC",
      computerUse: { sessionId: "s-s", platform: "android", mode: "agent-desktop", ownership: "stoppedByPerson" },
    });
    const aibAgentA = makeAiBrowserPortal({
      id: "ptl-aib-a",
      hostId: "host-a",
      agentKey: "host-a/hc:agentA",
      aiBrowserSpaceId: "sp-a",
    });

    // 3-pane split originally opened on agentA -> user closes agentA pane leaving [agentB, agentC],
    // while tab.agentKey STILL carries stale "host-a/hc:agentA"!
    const afterClosePane = selectFloatingAiBrowserItems({
      portalItems: [cuWorking, cuHandoff, cuUser, cuStopped, aibAgentA] as unknown as Array<Record<string, unknown>>,
      activeTab: { id: "tab-3pane", kind: "agent", agentKey: "host-a/hc:agentA" },
      visibleLeaves: [
        { id: "leaf-b", content: { kind: "agent", agentKey: "host-a/hc:agentB" } },
        { id: "leaf-c", content: { kind: "agent", agentKey: "host-a/hc:agentC" } },
      ],
    });
    const ids = afterClosePane.items.map((x) => x.id);
    assert.equal(ids.includes("ptl-aib-a"), false, "stale activeTab.agentKey must NOT leak Agent A AI browser into [B, C] split");
    assert.equal(ids.includes("ptl-cu-w"), false, "stale activeTab.agentKey must NOT leak Agent A Computer Use into [B, C] split");
    assert.equal(ids[0], "ptl-cu-h", "urgent agentHandoff must sort first regardless of active agent");
    assert.ok(ids.includes("ptl-cu-u"), "visible Agent B Computer Use (user) must surface");
    assert.ok(ids.includes("ptl-cu-s"), "visible Agent C Computer Use (stoppedByPerson) must surface");

    // Exclude Computer Use portal when already open in a visible `portal` leaf
    const withPortalLeaf = selectFloatingAiBrowserItems({
      portalItems: [cuUser, cuStopped] as unknown as Array<Record<string, unknown>>,
      visibleLeaves: [
        { id: "leaf-ptl", content: { kind: "portal", hostId: "host-a", agentKey: "host-a/hc:agentB", activePortalId: "ptl-cu-u" } },
        { id: "leaf-c", content: { kind: "agent", agentKey: "host-a/hc:agentC" } },
      ],
    });
    assert.equal(withPortalLeaf.items.some((x) => x.id === "ptl-cu-u"), false, "portal already open in visible portal leaf must be excluded");
    assert.equal(withPortalLeaf.items.some((x) => x.id === "ptl-cu-s"), true, "other visible agent's Computer Use portal must stay visible");

    // Empty visibleLeaves falls back cleanly to activeTab.agentKey
    const fallbackRes = selectFloatingAiBrowserItems({
      portalItems: [aibAgentA, cuUser] as unknown as Array<Record<string, unknown>>,
      activeTab: { id: "tab-a", kind: "agent", agentKey: "host-a/hc:agentA" },
      visibleLeaves: [],
    });
    assert.deepEqual(fallbackRes.items.map((x) => x.id), ["ptl-aib-a"]);

    // 3,000-step multi-host mixed AI Browser + Computer Use split-pane churn chaos fuzz
    const rng = makeRng(0x20260300);
    const hosts = ["h1", "h2", "h3"];
    const tids = ["t1", "t2", "t3", "t4"];
    const mixPortals: Array<Record<string, unknown>> = [];
    for (const h of hosts) {
      for (const t of tids) {
        mixPortals.push(
          makeCuPortal({
            id: `ptl-cu-${h}-${t}`,
            hostId: h,
            agentKey: `${h}/hc:${t}`,
            computerUse: { sessionId: `cu-${h}-${t}`, platform: "macos", mode: "background", ownership: "agentWorking" },
          }) as unknown as Record<string, unknown>,
        );
      }
    }
    for (let step = 0; step < 3_000; step += 1) {
      const staleHost = hosts[Math.floor(rng() * hosts.length)]!;
      const staleTid = tids[Math.floor(rng() * tids.length)]!;
      const liveHost = hosts[Math.floor(rng() * hosts.length)]!;
      const liveTid = tids[Math.floor(rng() * tids.length)]!;
      const liveKey = `${liveHost}/hc:${liveTid}`;
      const staleKey = `${staleHost}/hc:${staleTid}`;

      const out = selectFloatingAiBrowserItems({
        portalItems: mixPortals,
        activeTab: { id: "tab", kind: "agent", agentKey: staleKey },
        visibleLeaves: [{ id: "l1", content: { kind: "agent", agentKey: liveKey } }],
      });
      for (const it of out.items) {
        assert.equal(
          matchesFloatingAgentScope(String(it.hostId), String(it.agentKey), new Set([liveKey])),
          true,
          `step ${step}: leaked ${it.id} via stale activeTab.agentKey=${staleKey} when only ${liveKey} is visible`,
        );
      }
    }
  });
});

// ===========================================================================
// 2. Virtual Mouse Cursor (Zero Trail Lines!), Clock Skew & Portal Views
// ===========================================================================

describe("2. Smooth Virtual Cursor (zero trail lines), cross-host clock skew & Portal Computer Use", () => {
  test("AiBrowserCursorOverlay & ai-browser.css render smooth pointer + click animations with ZERO trail lines", () => {
    const overlaySrc = readDesktopFile("src/components/AiBrowserCursorOverlay.tsx");
    const aibCss = readDesktopFile("src/styles/ai-browser.css");

    assert.doesNotMatch(overlaySrc, /aib-ghost-trail/, "trail SVG class must be completely removed");
    assert.doesNotMatch(overlaySrc, /aib-ghost-drag-line/, "dashed drag line must be completely removed");
    assert.doesNotMatch(overlaySrc, /<line\b/, "trail <line> segments must be completely removed");
    assert.doesNotMatch(overlaySrc, /<circle\b/, "trail <circle> breadcrumb dots must be completely removed");
    assert.doesNotMatch(aibCss, /\.aib-ghost-trail\b/, "aib-ghost-trail CSS rule must be completely removed");
    assert.doesNotMatch(aibCss, /\.aib-ghost-drag-line\b/, "aib-ghost-drag-line CSS rule must be completely removed");
    assert.match(aibCss, /transition:\s*left 190ms cubic-bezier\(0\.22, 1, 0\.36, 1\),\s*top 190ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
    assert.match(aibCss, /@keyframes\s+aibGhostPress\b/);

    const now = Date.now();
    const stageRect = { left: 10, top: 20, width: 640, height: 400, scaleX: 0.5, scaleY: 0.5 };

    for (const surface of ["full", "pip", "hub"] as const) {
      for (const op of ["click", "dblclick", "drag", "scroll", "type", "move"] as const) {
        const cursor: BrowserCursorOverlay = {
          x: 640,
          y: 400,
          fromX: 120,
          fromY: 160,
          viewportW: 1280,
          viewportH: 800,
          box: { x: 600, y: 380, width: 80, height: 40 },
          label: `操作 ${op}`,
          op,
          at: now - 100,
        };
        const html = renderToStaticMarkup(
          React.createElement(AiBrowserCursorOverlay, {
            cursor,
            ownership: "agentWorking",
            stageRect,
            surface,
            spaceId: "sp-1",
            portalId: "ptl-1",
          }),
        );
        assert.match(html, /aib-ghost-pointer/);
        assert.doesNotMatch(html, /aib-ghost-trail/, `${surface}/${op} must never render trail SVG`);
        assert.doesNotMatch(html, /<line\b|<circle\b/, `${surface}/${op} must never render trail lines or dots`);
        if (op === "click") {
          assert.match(html, /aib-ghost-svg is-pressing/);
          assert.match(html, /aib-ghost-ripple is-outer/);
          assert.match(html, /aib-ghost-ripple is-inner/);
        }
        if (op === "dblclick") {
          assert.match(html, /aib-ghost-svg is-dblpress/);
          assert.match(html, /is-dbl-1/);
          assert.match(html, /is-dbl-2/);
        }
      }
    }

    // Exported pure signatures remain 100% intact
    assert.equal(AI_CURSOR_STALE_MS, 5_500);
    assert.equal(classifyCursorOp("dblclick"), "dblclick");
    assert.equal(
      isAiCursorOverlayVisible({ cursor: { x: 10, y: 20, viewportW: 100, viewportH: 100, at: now }, ownership: "user", nowMs: now }),
      false,
    );
    const proj = projectCursorToStage({ x: 640, y: 400, fromX: 100, fromY: 100, viewportW: 1280, viewportH: 800, at: now }, stageRect, "full");
    assert.ok(proj && proj.from);
  });

  test("portalClient.ts normalizes cross-host cursor clock skew (>500ms) for both aiBrowserCursor and computerUse.cursor without extending unchanged stale cursors", () => {
    resetStores();
    const baseNow = Date.now();
    const skewedBehindCursor: BrowserCursorOverlay = {
      x: 320,
      y: 240,
      viewportW: 1280,
      viewportH: 800,
      op: "click",
      label: "点击 提交",
      at: baseNow - 45_000, // remote host 45s behind local viewer clock!
    };

    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeAiBrowserPortal({
          id: "ptl-skew-aib",
          aiBrowserCursor: skewedBehindCursor,
        }),
        at: baseNow - 45_000,
      },
      "host-remote",
    );
    const storedAib = portalStore.get().itemsById["ptl-skew-aib"];
    assert.ok(storedAib?.aiBrowserCursor);
    assert.ok(
      Math.abs(Date.now() - storedAib.aiBrowserCursor.at) <= 500,
      `skewed aiBrowserCursor.at must be normalized to local clock, delta=${Date.now() - storedAib.aiBrowserCursor.at}`,
    );
    assert.equal(
      isAiCursorOverlayVisible({
        cursor: storedAib.aiBrowserCursor,
        ownership: "agentWorking",
        nowMs: Date.now(),
      }),
      true,
      "cross-host skewed cursor must be visible immediately after normalization",
    );

    // Same unchanged remote cursor arriving later MUST preserve cached normalized timestamp (never refresh forever)
    const firstNormalizedAt = storedAib.aiBrowserCursor.at;
    const reused = normalizePortalCursorClock(skewedBehindCursor, storedAib.aiBrowserCursor, "ptl-skew-aib:aib", firstNormalizedAt + 4_000);
    assert.equal(reused?.at, firstNormalizedAt, "unchanged cursor payload must keep original normalized timestamp");

    // New remote cursor coordinates/timestamp arriving with +30s ahead skew MUST re-stamp to fresh local clock
    const skewedAheadCuCursor: BrowserCursorOverlay = {
      x: 500,
      y: 600,
      viewportW: 1000,
      viewportH: 1000,
      op: "click",
      at: baseNow + 30_000,
    };
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-skew-cu",
          computerUse: {
            sessionId: "sess-skew",
            platform: "macos",
            mode: "background",
            ownership: "agentWorking",
            cursor: skewedAheadCuCursor,
          },
        }),
        at: baseNow + 30_000,
      },
      "host-remote",
    );
    const storedCu = portalStore.get().itemsById["ptl-skew-cu"];
    assert.ok(storedCu?.computerUse?.cursor);
    assert.ok(Math.abs(Date.now() - storedCu.computerUse.cursor.at) <= 500);

    // 200-step adversarial clock-skew storm (±1 hour, NaN, same-host <=500ms)
    const nowFixed = 1_750_000_000_000;
    const sameHost = normalizePortalCursorClock(
      { x: 10, y: 20, viewportW: 100, viewportH: 100, at: nowFixed - 120 },
      undefined,
      "same-host:aib",
      nowFixed,
    );
    assert.equal(sameHost?.at, nowFixed - 120, "same-host cursor within 500ms must preserve exact timestamp");

    const nanTs = normalizePortalCursorClock(
      { x: 10, y: 20, viewportW: 100, viewportH: 100, at: Number.NaN },
      undefined,
      "nan-host:aib",
      nowFixed,
    );
    assert.equal(nanTs?.at, nowFixed, "NaN remote timestamp must clamp cleanly to local viewer clock");

    for (let i = 0; i < 200; i += 1) {
      const skew = (i % 2 === 0 ? -1 : 1) * (600 + i * 18_000);
      const out = normalizePortalCursorClock(
        { x: i, y: i * 2, viewportW: 1000, viewportH: 1000, op: "click", at: nowFixed + skew },
        undefined,
        "storm:cu",
        nowFixed + i * 50,
      );
      assert.equal(out?.at, nowFixed + i * 50);
    }
  });

  test("PortalTabPane & PortalViewerModal wire <AiBrowserCursorOverlay surface='full' />, Computer Use controls, and Daily-AC/opencu attribution", () => {
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-tab-1",
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          computerUse: {
            sessionId: "sess-tab-1",
            platform: "macos",
            mode: "agent-desktop",
            ownership: "agentWorking",
            targetApp: "Xcode",
            cursor: { x: 420, y: 300, viewportW: 1000, viewportH: 1000, op: "click", at: Date.now() },
          },
        }),
        at: Date.now(),
      },
      "host-mac",
    );

    const tabHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(PortalTabPane, {
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          activePortalId: "ptl-cu-tab-1",
          onSelectPortalId: () => {},
          onExpandModal: () => {},
        }),
      ),
    );
    assert.match(tabHtml, /portal-tab-cu-bar/);
    assert.match(tabHtml, /macOS 虚拟桌面/);
    assert.match(tabHtml, /Xcode/);
    assert.match(tabHtml, /接管/);
    assert.match(tabHtml, /停止/);
    assert.match(tabHtml, /Daily-AC\/opencu/);
    assertCleanPocketHtml(tabHtml, "PortalTabPane OpenCU SSR");

    const tabSrc = readDesktopFile("src/components/PortalTabPane.tsx");
    const modalSrc = readDesktopFile("src/components/PortalViewerModal.tsx");
    for (const [name, src] of [
      ["PortalTabPane.tsx", tabSrc],
      ["PortalViewerModal.tsx", modalSrc],
    ] as const) {
      assert.match(src, /<AiBrowserCursorOverlay[\s\S]*?surface="full"/, `${name} must mount <AiBrowserCursorOverlay surface="full" />`);
      assert.match(src, /cu\.takeover/, `${name} must call cu.takeover`);
      assert.match(src, /cu\.resume/, `${name} must call cu.resume`);
      assert.match(src, /cu\.stop/, `${name} must call cu.stop`);
      assert.match(src, /Daily-AC\/opencu/, `${name} must display Daily-AC/opencu attribution`);
      assert.match(src, /stoppedByPerson"\s*\?\s*"user"/, `${name} must map stoppedByPerson to user for cursor visibility guard`);
    }
    assert.equal(COMPUTER_USE_UPSTREAM_REPO, "https://github.com/Daily-AC/opencu");
  });
});

// ===========================================================================
// 3. Multi-Image Chat Gallery Fix (image-43.png)
// ===========================================================================

describe("3. Multi-Image Chat Gallery sliver fix, deduplication & >8 folding", () => {
  test("prepareInlineImageStripTargets deduplicates preserving order, selects solo/pair/gallery, and folds >8 to 7 + overflow", () => {
    assert.equal(CHAT_IMG_GALLERY_FOLD_LIMIT, 8);
    assert.equal(CHAT_IMG_GALLERY_VISIBLE_WHEN_FOLDED, 7);

    const solo = prepareInlineImageStripTargets(["/tmp/a.png", "/tmp/a.png"]);
    assert.deepEqual(solo.uniqueTargets, ["/tmp/a.png"]);
    assert.equal(solo.layoutMode, "solo");
    assert.equal(solo.hiddenCount, 0);
    assert.equal(solo.canCollapse, false);

    const pair = prepareInlineImageStripTargets(["/tmp/a.png", "/tmp/b.svg", "/tmp/a.png"]);
    assert.deepEqual(pair.uniqueTargets, ["/tmp/a.png", "/tmp/b.svg"]);
    assert.equal(pair.layoutMode, "pair");
    assert.equal(pair.hiddenCount, 0);

    // Exact image-43.png case: 2 PNGs + 6 SVGs = 8 images -> gallery, all 8 visible, 0 folded
    const eightTargets = [
      "/tmp/shot-1.png",
      "/tmp/shot-2.png",
      "/tmp/icon-1.svg",
      "/tmp/icon-2.svg",
      "/tmp/icon-3.svg",
      "/tmp/icon-4.svg",
      "/tmp/icon-5.svg",
      "/tmp/icon-6.svg",
    ];
    const eight = prepareInlineImageStripTargets(eightTargets);
    assert.equal(eight.layoutMode, "gallery");
    assert.equal(eight.visibleTargets.length, 8);
    assert.equal(eight.hiddenCount, 0);
    assert.equal(eight.canCollapse, false);

    // 11 images with duplicates -> 10 unique -> folded to 7 + "+3 张"
    const rawMany = [
      ...eightTargets,
      "/tmp/icon-1.svg", // duplicate
      "/tmp/extra-9.png",
      "/tmp/extra-10.svg",
    ];
    const folded = prepareInlineImageStripTargets(rawMany, false);
    assert.equal(folded.uniqueTargets.length, 10);
    assert.equal(folded.visibleTargets.length, 7);
    assert.equal(folded.hiddenCount, 3);
    assert.equal(folded.canCollapse, true);

    const expanded = prepareInlineImageStripTargets(rawMany, true);
    assert.equal(expanded.visibleTargets.length, 10);
    assert.equal(expanded.hiddenCount, 0);
    assert.equal(expanded.canCollapse, true);
  });

  test("InlineImageStrip SSR & chat-tools.css enforce flex-start, solo/pair/gallery uniform tiles, and >8 expand tile", () => {
    const html10 = renderToStaticMarkup(
      React.createElement(InlineImageStrip, {
        targets: Array.from({ length: 10 }, (_, i) => `/tmp/asset-${i + 1}.${i < 2 ? "png" : "svg"}`),
        agentKey: "host-a/hc:t1",
        deviceId: "host-a",
      }),
    );
    assert.match(html10, /chat-img-strip is-gallery/);
    assert.match(html10, /data-count="10"/);
    assert.equal((html10.match(/class="chat-img-card/g) ?? []).length, 7, "10-image strip must fold to 7 visible tiles");
    assert.match(html10, /class="chat-img-more"[\s\S]*?\+3 张/);
    assertCleanPocketHtml(html10, "InlineImageStrip 10-image SSR");

    const chatCss = readDesktopFile("src/styles/chat-tools.css");
    assert.match(chatCss, /\.chat-img-strip\s*\{[\s\S]*?align-items:\s*flex-start;/);
    assert.match(chatCss, /\.chat-img-strip\.is-solo\s+\.chat-img-card\s*\{[\s\S]*?min-width:\s*96px;[\s\S]*?min-height:\s*64px;/);
    assert.match(chatCss, /\.chat-img-strip\.is-pair\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(120px,\s*184px\)\);/);
    assert.match(chatCss, /\.chat-img-strip\.is-pair\s+\.chat-img-card\s*\{[\s\S]*?height:\s*112px;/);
    assert.match(chatCss, /\.chat-img-strip\.is-gallery\s*\{[\s\S]*?grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(88px,\s*108px\)\);/);
    assert.match(chatCss, /\.chat-img-strip\.is-gallery\s+\.chat-img-card\s*\{[\s\S]*?height:\s*76px;/);
    assert.match(chatCss, /\.chat-img-name-pill\b/);
    assert.match(chatCss, /\.chat-img-more\b/);
    assert.match(chatCss, /\.chat-img-collapse\b/);
  });
});

// ===========================================================================
// 4. CodeViewer, Shell Escape Dismiss, Shortcuts IS_MAC, shell.css & Startup CDP
// ===========================================================================

describe("4. CodeViewer, shellStore Escape dismiss, shortcuts IS_MAC, shell.css z-index & App.tsx startup CDP cookie sync", () => {
  test("CodeViewer strips CRLF \\r for regex $, allows Meta||Ctrl Find on macOS Web/H5, and enforces softWrap/highlight/match stability invariants", () => {
    const lfLines = ["const a = 1;", "const b = 2;"];
    assert.equal(normalizeCodeViewerLines(lfLines), lfLines, "LF-only files must return exact input reference (zero alloc)");

    const crlfLines = ["export const alpha = 1;\r", "export const beta = 2;\r", "tail"];
    const stripped = normalizeCodeViewerLines(crlfLines);
    assert.deepEqual(stripped, ["export const alpha = 1;", "export const beta = 2;", "tail"]);
    const regexRes = searchCodeLines(stripped, "1;$", { regex: true });
    assert.equal(regexRes.matches.length, 1, "regex $ must match CRLF lines after trailing \\r stripping");
    assert.equal(regexRes.matches[0]?.lineIdx, 0);

    // macOS Web/H5 accepts either Meta or Ctrl (exclusive)
    assert.equal(isCodeViewerModShortcut({ metaKey: true, ctrlKey: false }, "h5-macos", true), true);
    assert.equal(isCodeViewerModShortcut({ metaKey: false, ctrlKey: true }, "h5-macos", true), true);
    assert.equal(isCodeViewerModShortcut({ metaKey: true, ctrlKey: true }, "h5-macos", true), false);
    // Tauri macOS uses Meta only; Windows/Linux uses Ctrl only
    assert.equal(isCodeViewerModShortcut({ metaKey: true, ctrlKey: false }, "macos", true), true);
    assert.equal(isCodeViewerModShortcut({ metaKey: false, ctrlKey: true }, "macos", true), false);
    assert.equal(isCodeViewerModShortcut({ metaKey: false, ctrlKey: true }, "windows", false), true);
    assert.equal(isCodeViewerModShortcut({ metaKey: true, ctrlKey: false }, "windows", false), false);

    const cvSrc = readDesktopFile("src/components/VirtualizedCodeViewer.tsx");
    const wbSrc = readDesktopFile("src/views/WorkbenchView.tsx");
    assert.match(wbSrc, /shownText\.split\(\/\\r\?\\n\/\)/, "WorkbenchView must split CRLF cleanly");
    assert.match(cvSrc, /if\s*\(\s*softWrapRef\.current\s*\)\s*\{[\s\S]*?return;/, "softWrap scroll must exit before setScrollTop");
    assert.match(cvSrc, /wrapTokensByLine/, "softWrap mode must memoize syntax tokens");
    assert.match(cvSrc, /lastAppliedHighlightRef/, "highlightStartLine jump must be guarded against resize/Find snap-back");
    assert.match(cvSrc, /scrollToLineRef\.current\(/, "search match reset effect must use scrollToLineRef so resize/wrap preserves activeMatchIdx");
  });

  test("shellStore Escape dismissal leaves ZERO debounce lock while pointerdown-outside still absorbs trailing click", () => {
    resetStores();

    // 1) Escape dismissal -> immediate toggleBrowserHub() MUST re-open cleanly
    openBrowserHub();
    assert.equal(shellStore.get().browserHubOpen, true);
    closeBrowserHub("escape");
    assert.equal(shellStore.get().browserHubOpen, false);
    toggleBrowserHub();
    assert.equal(shellStore.get().browserHubOpen, true, "Escape close must NOT arm 260ms debounce lock");

    // 2) Pointerdown-outside dismissal -> immediate trailing click toggleBrowserHub() MUST be absorbed
    closeBrowserHub("pointerdown-outside");
    assert.equal(shellStore.get().browserHubOpen, false);
    toggleBrowserHub();
    assert.equal(shellStore.get().browserHubOpen, false, "pointerdown-outside close must absorb trailing click bounce");

    // 3) Next intentional toggle opens again cleanly
    toggleBrowserHub();
    assert.equal(shellStore.get().browserHubOpen, true);
  });

  test("shortcuts.ts detectIsMac recognizes macOS in Web/H5 browsers while rejecting Windows, Linux, Android, and iOS Safari", () => {
    assert.equal(detectIsMac(null, "macos"), true);
    assert.equal(detectIsMac(null, "h5-macos"), true);
    assert.equal(detectIsMac({ userAgentData: { platform: "macOS" } }, "web"), true);
    assert.equal(detectIsMac({ platform: "MacIntel" }, "web"), true);
    assert.equal(
      detectIsMac({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" }, "web"),
      true,
    );
    // Reject non-macOS & iOS "like Mac OS X"
    assert.equal(detectIsMac({ userAgentData: { platform: "Windows" }, platform: "Win32" }, "web"), false);
    assert.equal(detectIsMac({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }, "web"), false);
    assert.equal(
      detectIsMac({ platform: "iPhone", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, "web"),
      false,
    );
    assert.equal(detectIsMac(null, "windows"), false);
    assert.equal(detectIsMac(null, "linux"), false);
  });

  test("shell.css layers .cmd-hint/.v3-spatial-hint/.v3-chord-hud at z-index 60 above .aib-pip (44) while preserving v0.2.96 z-index assertions", () => {
    const shellCss = readDesktopFile("src/styles/shell.css");
    const pipCss = readDesktopFile("src/styles/ai-browser-pip.css");

    const pipZ = Number(/\.aib-pip\s*\{[^}]*z-index:\s*(\d+)/.exec(pipCss)?.[1] ?? 0);
    assert.equal(pipZ, 44);
    assert.match(shellCss, /\.cmd-hint,\s*\.v3-spatial-hint\s*\{[^}]*z-index:\s*60/);
    assert.match(shellCss, /\.v3-chord-hud\s*\{[^}]*z-index:\s*60/);
    assert.match(shellCss, /:root\[data-shortcut-hints\]\s+\.v3-tabs\s*\{[^}]*z-index:\s*4[6-9]/);
    assert.match(shellCss, /:root\[data-shortcut-hints\]\s+\.v3-brand[\s\S]*?z-index:\s*4[7-9]/);
  });

  test("App.tsx triggers startup autoCookieSync for BOTH target='native' and target='cdp' honoring privacy config guards", () => {
    const appSrc = readDesktopFile("src/App.tsx");
    assert.match(appSrc, /b\.cookieImport\s*!==\s*"off"\s*&&\s*b\.autoImportCookies\s*!==\s*false/);
    assert.match(appSrc, /autoCookieSync\.syncTarget\(\{[\s\S]*?target:\s*"native"[\s\S]*?trigger:\s*"startup"/);
    assert.match(appSrc, /autoCookieSync\.syncTarget\(\{[\s\S]*?target:\s*"cdp"[\s\S]*?trigger:\s*"startup"/);
    assert.match(appSrc, /portalStore\.subscribe\(syncLocalAiBrowserPortals\)/);
  });
});
