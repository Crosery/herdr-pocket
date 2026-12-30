import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import {
  CHAT_STICK_BOTTOM_THRESHOLD_PX,
  computeClampedBottomScrollTop,
  reconcilePinnedChatScroll,
} from "../src/lib/chatLayoutTelemetry.ts";
import { looksLikeClickableFilePath, parseFileTarget } from "../src/lib/openFileTarget.ts";
import {
  computePortalFrameRect,
  guestPointToStagePoint,
  stagePointToGuestPoint,
} from "../src/lib/portalStageCoords.ts";
import { selectFloatingAiBrowserItems } from "../src/lib/aiBrowserPip.ts";
import { computeSecondaryOverlayOffsetPx, sharedDockOffset } from "../src/lib/floatingDock.ts";
import {
  focusedLeafOfTab,
  focusTabPane,
  openAgentTab,
  openFileTab,
  shellStore,
  splitTabPane,
  tabLeaves,
} from "../src/shell/shellStore.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("assistant-bg-flash-and-desktop-bugs-repro.test.ts")
    ) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

describe("1. Assistant background flash / undefined var(--bg) / zero-Suspense regressions", () => {
  test("zero undefined var(--bg) in shell.css, assistant-call.css, app.css and opaque canvas tokens set", () => {
    const shellCss = readDesktop("src/styles/shell.css");
    const callCss = readDesktop("src/styles/assistant-call.css");
    const appCss = readDesktop("src/styles/app.css");

    for (const [name, css] of [
      ["shell.css", shellCss],
      ["assistant-call.css", callCss],
      ["app.css", appCss],
    ] as const) {
      assert.doesNotMatch(css, /var\(\s*--bg\s*(?:,|\))/, `${name} must never reference undefined var(--bg)`);
    }

    assert.match(shellCss, /\.v3-work\s*\{[^}]*background:\s*var\(--v3-canvas\);/s);
    assert.match(shellCss, /\.v3-stage-surface\s*\{[^}]*background:\s*var\(--v3-canvas\);/s);
    assert.match(shellCss, /\.v3-assistant-stage\s*\{[^}]*background:\s*var\(--v3-canvas\);/s);
    assert.match(shellCss, /\.v3-assistant-stage\.is-centered-dot\s*\{[^}]*background:\s*var\(--v3-canvas\);/s);
    assert.match(callCss, /\.asst-drop-veil\s*\{[^}]*var\(--page\)/s);
    assert.match(appCss, /:root\[data-theme="dark"\]\s+\.ink-scene-badge\s*\{[^}]*var\(--page\)/s);
  });

  test("zero opacity:0 stage enter flash, suppressed avatar float-in replay, and cleared no-op backdrop-filters", () => {
    const shellCss = readDesktop("src/styles/shell.css");
    const callCss = readDesktop("src/styles/assistant-call.css");
    const appCss = readDesktop("src/styles/app.css");

    assert.match(shellCss, /\.v3-stage-surface\.is-assistant-enter\s*\{\s*animation:\s*none;\s*\}/);
    assert.match(shellCss, /\.v3-stage-surface\.is-work-enter\s*\{\s*animation:\s*none;\s*\}/);
    assert.doesNotMatch(shellCss, /@keyframes\s+v3-stage-(?:dot|work)-enter/);

    assert.match(callCss, /\.asst-avatar-stage\.is-stage\s+\.asst-dot-mascot-anchor\s*\{\s*animation:\s*none;\s*\}/);
    assert.match(
      callCss,
      /\.composer-card\.is-dot-pill\s*\{[^}]*backdrop-filter:\s*none;[^}]*-webkit-backdrop-filter:\s*none;/s,
    );
    assert.doesNotMatch(callCss, /:has\(/, "assistant-call.css must not use :has()");

    // No-op backdrop-filter removed from opaque chord sheet card and opaque composer card
    const chordBlock = shellCss.slice(
      shellCss.indexOf(".v3-chord-sheet-card {"),
      shellCss.indexOf(".v3-chord-sheet-card {") + 500,
    );
    assert.doesNotMatch(chordBlock, /backdrop-filter:/);

    const composerBlock = appCss.slice(
      appCss.indexOf(".composer-card {"),
      appCss.indexOf(".composer-card {") + 500,
    );
    assert.doesNotMatch(composerBlock, /backdrop-filter:/);
  });

  test("AssistantView is statically imported without Suspense flash in ShellWork & MobileAppShell; DesktopShell is memoized & warms assistant", () => {
    const shellWork = readDesktop("src/shell/ShellWork.tsx");
    const mobileShell = readDesktop("src/mobile/MobileAppShell.tsx");
    const desktopShell = readDesktop("src/shell/DesktopShell.tsx");

    assert.match(shellWork, /import\s*\{\s*AssistantView\s*\}\s*from\s*"\.\.\/views\/AssistantView"/);
    assert.doesNotMatch(shellWork, /lazy\(\(\)\s*=>\s*import\("\.\.\/views\/AssistantView"\)/);
    assert.match(shellWork, /\{panel === "assistant" \? <AssistantView onOpenAgent=\{openAgentTab\}(?: parked=\{[^}]+\})? \/> : null\}/);

    assert.match(mobileShell, /import\s*\{\s*AssistantView\s*\}\s*from\s*"\.\.\/views\/AssistantView"/);
    assert.doesNotMatch(mobileShell, /lazy\(\(\)\s*=>\s*import\("\.\.\/views\/AssistantView"\)/);
    const asstPos = mobileShell.indexOf('{tab === "assistant" ? <AssistantView');
    const suspPos = mobileShell.indexOf("<Suspense");
    assert.ok(asstPos > 0 && suspPos > asstPos, "MobileAppShell must render AssistantView outside Suspense");

    assert.match(desktopShell, /export const DesktopShell = memo\(function DesktopShell\(/);
    assert.match(desktopShell, /loadAssistant\(\)/);
  });
});

describe("2. Desktop root render-storm, 6-pane split perf, dead code, & chunking guardrails", () => {
  test("App.tsx removes dead activeContent & isolates agents/assistant subscriptions from desktop PocketAppShell", () => {
    const appSrc = readDesktop("src/App.tsx");
    assert.doesNotMatch(appSrc, /\bconst activeContent\b/);
    assert.doesNotMatch(appSrc, /import\s*\{\s*AgentsView\s*\}/);
    assert.doesNotMatch(appSrc, /import\s*\{\s*DevicesView\s*\}/);
    const shellStart = appSrc.indexOf("function PocketAppShell()");
    assert.ok(shellStart > 0);
    const shellBody = appSrc.slice(shellStart);
    assert.doesNotMatch(shellBody, /liveStore\.use\(\(s\)\s*=>\s*s\.agents\)/);
    assert.doesNotMatch(shellBody, /assistantStore\.use\(/);
    assert.match(shellBody, /const handleToggleSidebar = useCallback\(/);
    assert.match(shellBody, /const handlePairPhone = useCallback\(/);
    assert.match(shellBody, /const handleConnectRelay = useCallback\(/);
    assert.match(shellBody, /const handleReopenGuide = useCallback\(/);
  });

  test("PureAssistantStage, ShellWork, AiBrowserFloatingPiP, AgentsView, AssistantInlineWorkspace, dead file, & Vite chunking", () => {
    const stageSrc = readDesktop("src/components/PureAssistantStage.tsx");
    const shellWorkSrc = readDesktop("src/shell/ShellWork.tsx");
    const subStreamSrc = readDesktop("src/lib/useSubagentSessionStream.ts");
    const pipSrc = readDesktop("src/components/AiBrowserFloatingPiP.tsx");
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const inlineWsSrc = readDesktop("src/components/AssistantInlineWorkspace.tsx");
    const viteCfg = readDesktop("vite.config.ts");

    assert.match(stageSrc, /!isAssistantPortalAgentKey\(it\.agentKey\)/);
    assert.match(shellWorkSrc, /isAssistantPortalAgentKey\(it\.agentKey\)/);
    assert.match(shellWorkSrc, /focusedUnit=\{modHeld \? focusedUnit : null\}/);
    assert.ok(
      /document\.visibilityState !== "visible"/.test(shellWorkSrc) ||
        (/useSubagentSessionStream\(/.test(shellWorkSrc) &&
          /document\.visibilityState\s*(?:===|!==)\s*"visible"/.test(subStreamSrc)),
      "ShellWork (or extracted useSubagentSessionStream) must guard polling against hidden document.visibilityState",
    );

    // PureAssistantStage goBack / toggleCard must not mutate external state inside setState updaters
    const goBackSlice = stageSrc.slice(stageSrc.indexOf("const goBack = useCallback("), stageSrc.indexOf("const backLabel ="));
    assert.doesNotMatch(goBackSlice, /setNavStack\(\(prev\)\s*=>/);
    const toggleCardSlice = stageSrc.slice(stageSrc.indexOf("const toggleCard = useCallback("), stageSrc.indexOf("const openSources ="));
    assert.doesNotMatch(toggleCardSlice, /setProfileOpen\(\(prev\)\s*=>/);

    // AiBrowserFloatingPiP suspendedByInline wiring
    assert.match(pipSrc, /if\s*\(suspendedByInline\)\s*\{[\s\S]{0,160}clearFloatingAiBrowserLayer\(registeredDock\.current\)/);
    assert.match(pipSrc, /isPortraitCu,\s*isTucked,\s*suspendedByInline\]/);
    assert.match(pipSrc, /!isTucked\s*&&\s*!suspendedByInline\s*&&\s*!isDocked/);

    // AgentsView: autoResume cancellation in !candidate, split motion ResizeObserver guards, prewarm splitPaneCount gate, agent.commands cache
    assert.match(agentsSrc, /if\s*\(!candidate\)\s*\{\s*cancelPendingAutoResume\(\);/);
    assert.match(agentsSrc, /AGENT_COMMANDS_CACHE_TTL_MS\s*=\s*30_000/);
    assert.match(agentsSrc, /splitPaneCount\s*<=\s*1/);
    const roMatches = agentsSrc.match(/isSplitMotionActive\(\)\)\s*return;/g) ?? [];
    assert.ok(roMatches.length >= 3, `expected >= 3 isSplitMotionActive() ResizeObserver guards, got ${roMatches.length}`);

    // Lazy qrcode import in AssistantInlineWorkspace
    assert.doesNotMatch(inlineWsSrc, /^import\s+QRCode\s+from\s+"qrcode"/m);
    assert.match(inlineWsSrc, /import\("qrcode"\)/);

    // Dead HarnessFeatureBadges.tsx deleted
    assert.equal(existsSync(resolve(DESKTOP_ROOT, "src/components/harnesses/HarnessFeatureBadges.tsx")), false);

    // Vite manualChunks configured
    for (const chunkName of ["vendor-react", "vendor-xterm", "vendor-icons", "protocol-data"]) {
      assert.ok(viteCfg.includes(`"${chunkName}"`), `vite.config.ts must define manualChunk ${chunkName}`);
    }
  });
});

describe("3. Pure desktop lib invariant counterexamples (CE-04b, CE-06a/b, CE-08a/b/c, CE-09b/c)", () => {
  test("CE-06a: 37x(-2px) and 75x(-1px) micro-drag upward across 72px threshold never yanks back to bottom", () => {
    for (const stepPx of [1, 2]) {
      const stepsNeeded = Math.ceil((CHAT_STICK_BOTTOM_THRESHOLD_PX + 10) / stepPx);
      let scrollHeight = 5_000;
      const clientHeight = 800;
      let scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight);
      let prevScrollTop = scrollTop;
      let stick = true;

      for (let i = 0; i < stepsNeeded; i += 1) {
        scrollHeight += 8;
        scrollTop -= stepPx;
        const verdict = reconcilePinnedChatScroll({
          prevStickToBottom: stick,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          userScrollingUp: false,
          smoothScrollInFlight: false,
          source: i % 2 === 0 ? "scroll" : "resize",
        });
        assert.equal(verdict.nextStickToBottom, false, `stepPx=-${stepPx} step ${i}: must unstick immediately`);
        assert.equal(verdict.shouldPinToBottom, false, `stepPx=-${stepPx} step ${i}: must NEVER snap back to bottom`);
        stick = verdict.nextStickToBottom;
        prevScrollTop = scrollTop;
      }
    }
  });

  test("CE-06b: userScrollingUp=true overrides overscrollPx > 2 on both scroll and resize sources", () => {
    for (const source of ["scroll", "resize"] as const) {
      for (const prevStickToBottom of [true, false]) {
        const verdict = reconcilePinnedChatScroll({
          prevStickToBottom,
          prevScrollTop: 1000,
          scrollTop: 1050, // 50px elastic overscroll past maxScrollTop=1000
          scrollHeight: 1800,
          clientHeight: 800,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          userScrollingUp: true,
          smoothScrollInFlight: false,
          source,
        });
        assert.deepEqual(
          verdict,
          { nextStickToBottom: false, shouldPinToBottom: false },
          `source=${source} prevStick=${prevStickToBottom}: userScrollingUp=true must NEVER pin to bottom`,
        );
      }
    }
  });

  test("CE-08a/b/c: openFileTarget coherence on empty file://, %2e%2e traversal normalization, and %23/%3F filename preservation", () => {
    // CE-08a: strict coherence between looksLikeClickableFilePath and parseFileTarget
    for (const bad of ["file://", "file://#L5", "file://#anchor", "file://?q=1", "file:///", "file://localhost/"]) {
      assert.equal(parseFileTarget(bad, "/Users/dev/work/app"), null, `parseFileTarget(${bad}) must be null`);
      assert.equal(looksLikeClickableFilePath(bad), false, `looksLikeClickableFilePath(${bad}) must be false`);
    }

    // CE-08b: %2e%2e normalized BEFORE cwd prefix stripping — never produces ../ relative traversal under cwd
    const escaped = parseFileTarget("file:///Users/dev/work/app/%2e%2e/secret.txt", "/Users/dev/work/app");
    assert.deepEqual(escaped, {
      path: "/Users/dev/work/secret.txt",
      title: "secret.txt",
      absPath: "/Users/dev/work/secret.txt",
    });
    assert.equal(escaped!.path.includes(".."), false);

    const doubleEscaped = parseFileTarget("/Users/dev/work/app/%2e%2e/%2e%2e/etc/passwd", "/Users/dev/work/app");
    assert.deepEqual(doubleEscaped, {
      path: "/Users/dev/etc/passwd",
      title: "passwd",
      absPath: "/Users/dev/etc/passwd",
    });
    assert.equal(doubleEscaped!.path.includes(".."), false);

    const insideNormalized = parseFileTarget("file:///Users/dev/work/app/./sub/%2e%2e/README.md#L3", "/Users/dev/work/app");
    assert.deepEqual(insideNormalized, {
      path: "README.md",
      title: "README.md",
      absPath: "/Users/dev/work/app/README.md",
      line: 3,
    });

    // CE-08c: strip #L/#anchor/?query BEFORE decodeURIComponent so %23 and %3F stay intact
    const hashInName = parseFileTarget("file:///Users/dev/work/app/docs/C%23%20Notes.md#L10-L20", "/Users/dev/work/app");
    assert.deepEqual(hashInName, {
      path: "docs/C# Notes.md",
      title: "C# Notes.md",
      absPath: "/Users/dev/work/app/docs/C# Notes.md",
      line: 10,
      endLine: 20,
    });

    const queryInName = parseFileTarget("file:///Users/dev/work/app/docs/what%3F.md?v=2#top", "/Users/dev/work/app");
    assert.deepEqual(queryInName, {
      path: "docs/what?.md",
      title: "what?.md",
      absPath: "/Users/dev/work/app/docs/what?.md",
    });

    const encodedLineNotAnchor = parseFileTarget("file:///Users/dev/work/app/a.ts%23L10", "/Users/dev/work/app");
    assert.deepEqual(encodedLineNotAnchor, {
      path: "a.ts#L10",
      title: "a.ts#L10",
      absPath: "/Users/dev/work/app/a.ts#L10",
    });
  });

  test("CE-04b: stagePointToGuestPoint matches computePortalFrameRect fallback when contentWidth/contentHeight <= 0", () => {
    for (const badDim of [0, -100, Number.NaN]) {
      const metrics = {
        stageWidth: 800,
        stageHeight: 600,
        contentWidth: badDim,
        contentHeight: badDim,
        zoom: 1,
        panX: 0,
        panY: 0,
      };
      const frame = computePortalFrameRect(metrics);
      assert.equal(frame.width, 800);
      assert.equal(frame.height, 600);

      const projected = guestPointToStagePoint(400, 300, metrics);
      const back = stagePointToGuestPoint(projected.x, projected.y, metrics);
      assert.equal(back.inside, true, `degenerate dim=${badDim}: center click must be inside`);
      assert.ok(Math.abs(back.x - 400) < 1e-6, `expected x≈400, got ${back.x}`);
      assert.ok(Math.abs(back.y - 300) < 1e-6, `expected y≈300, got ${back.y}`);
    }
  });

  test("CE-09b: non-empty visibleLeaves prevents stale activeTab.kind='ai-browser' from suppressing PiP", () => {
    const portal = {
      id: "ptl-1",
      hostId: "host-a",
      aiBrowserSpaceId: "sp-ai-1",
      aiBrowserOwnership: "agentWorking",
      agentKey: "host-a/hc:t1",
      updatedAt: 100,
    };
    const res = selectFloatingAiBrowserItems({
      portalItems: [portal],
      activeTab: { id: "tab-1", kind: "ai-browser", hostId: "host-a", spaceId: "sp-ai-1" },
      visibleLeaves: [{ id: "leaf-agent", content: { kind: "agent", agentKey: "host-a/hc:t1" } }],
    });
    assert.deepEqual(
      res.items.map((it) => it.id),
      ["ptl-1"],
      "stale activeTab.kind='ai-browser' must not suppress PiP when visibleLeaves has no matching ai-browser leaf",
    );
  });

  test("CE-09c: sharedDockOffset returns Math.max across all untucked AI browser layers", () => {
    const smallLayer = {
      aiBrowserCount: 1,
      aiBrowserHeight: 38,
      aiBrowserExpanded: false,
      portalCount: 0,
      urgentHandoff: false,
    };
    const tallLayer = {
      aiBrowserCount: 1,
      aiBrowserHeight: 320,
      aiBrowserExpanded: true,
      portalCount: 0,
      urgentHandoff: false,
    };
    const portalLayer = {
      aiBrowserCount: 0,
      aiBrowserHeight: 0,
      aiBrowserExpanded: false,
      portalCount: 1,
      urgentHandoff: false,
    };
    const expectedTall = computeSecondaryOverlayOffsetPx({ ...tallLayer, portalCount: 1 });
    const expectedSmall = computeSecondaryOverlayOffsetPx({ ...smallLayer, portalCount: 1 });
    assert.ok(expectedTall > expectedSmall);

    const actual = sharedDockOffset(
      {
        layersByAgent: {
          "host-a/hc:small": smallLayer,
          "host-a/hc:tall": tallLayer,
          "host-a/hc:portal": portalLayer,
        },
        tuckedByAgent: {},
      },
      "host-a/hc:portal",
    );
    assert.equal(actual, expectedTall, "sharedDockOffset must take Math.max across untucked layers, not first layer");
  });
});

describe("4. shellStore & WorkbenchView regressions", () => {
  test("shellStore.openFileTab clears stale endLine on single-line jump & focusTabPane preserves activeBySpace + split.root", () => {
    shellStore.set({
      tabs: [],
      active: null,
      selectedSpace: null,
      activeBySpace: {},
    });

    openFileTab("h1/hc:a1", "src/app.ts", "app.ts", { line: 10, endLine: 40 });
    let tab = shellStore.get().tabs[0];
    assert.equal(tab?.kind, "file");
    if (tab?.kind === "file") {
      assert.equal(tab.line, 10);
      assert.equal(tab.endLine, 40);
    }

    // Re-open same file with only `{ line: 50 }` (no endLine) -> stale endLine=40 MUST be cleared!
    openFileTab("h1/hc:a1", "src/app.ts", "app.ts", { line: 50 });
    tab = shellStore.get().tabs[0];
    assert.equal(tab?.kind, "file");
    if (tab?.kind === "file") {
      assert.equal(tab.line, 50);
      assert.equal(tab.endLine, undefined, "stale endLine must be cleared so highlight range never inverts");
    }

    // focusTabPane must NOT clone activeBySpace when activeBySpace[scopeKey] === tabId,
    // and MUST preserve tab.split.root reference identity across pane focus switches!
    shellStore.set({ tabs: [], active: null, selectedSpace: null, activeBySpace: {} });
    openAgentTab("h1/hc:a1", "chat");
    const firstTab = shellStore.get().tabs[0]!;
    const paneA = focusedLeafOfTab(firstTab).id;
    splitTabPane(firstTab.id, paneA, "right", { kind: "agent", agentKey: "h1/hc:a2", mode: "chat" });
    const splitTabBefore = shellStore.get().tabs[0]!;
    const leaves = tabLeaves(splitTabBefore);
    assert.equal(leaves.length, 2);
    const prevActiveBySpace = shellStore.get().activeBySpace;
    const prevRoot = splitTabBefore.split!.root;

    const otherPane = leaves.find((l) => l.id !== focusedLeafOfTab(splitTabBefore).id)!.id;
    focusTabPane(splitTabBefore.id, otherPane);

    const afterState = shellStore.get();
    assert.equal(afterState.activeBySpace, prevActiveBySpace, "activeBySpace must keep reference identity on same-tab pane focus");
    assert.equal(afterState.tabs[0]!.split!.root, prevRoot, "split.root must keep reference identity on pane focus click");
    assert.equal(afterState.tabs[0]!.split!.focusedPaneId, otherPane);
  });

  test("WorkbenchView partial search errors stay honest & FileTreeLoadController.revealPath persists across loads", async () => {
    const { reconcileWorkspaceSearchOutcomes, createFileTreeLoadController } = await import(
      "../src/views/WorkbenchView.tsx"
    );

    const okFiles: PromiseSettledResult<{
      mode: "files";
      root: string;
      engine: "rust-ignore";
      tookMs: number;
      fileHits: Array<{ relPath: string; absPath: string; name: string; score: number }>;
    }> = {
      status: "fulfilled",
      value: {
        mode: "files",
        root: "/repo",
        engine: "rust-ignore",
        tookMs: 3,
        fileHits: [{ relPath: "src/app.ts", absPath: "/repo/src/app.ts", name: "app.ts", score: 100 }],
      },
    };
    const failedContent: PromiseSettledResult<never> = {
      status: "rejected",
      reason: new Error("ripgrep timed out"),
    };

    const partial = reconcileWorkspaceSearchOutcomes(okFiles, failedContent, (e) => (e as Error).message);
    assert.equal(partial.bothFailed, false);
    assert.equal(partial.fileError, null);
    assert.equal(partial.fileResult?.fileHits?.length, 1);
    assert.equal(partial.contentResult, null);
    assert.equal(partial.contentError, "ripgrep timed out", "content failure must NOT be silently masked as 0 hits");

    // FileTreeLoadController.revealPath updates controller's open Set so subsequent load completions never collapse dirs
    const resolvers = new Map<string, () => void>();
    let latestOpen = new Set<string>();
    const ctrl = createFileTreeLoadController(
      {
        key: "dev1/hc:t1",
        deviceId: "dev1",
        source: "hc",
        localId: "t1",
        harness: "codex",
        status: "idle",
        cwd: "/repo",
        updatedAt: Date.now(),
      },
      false,
      false,
      {
        callFilesList: (_deviceId, params) =>
          new Promise((resolveList) => {
            resolvers.set(params.path, () =>
              resolveList({ root: "/repo", path: params.path, entries: [] }),
            );
          }),
        onStateChange: (snap) => {
          latestOpen = snap.open;
        },
      },
    );

    ctrl.activate();
    ctrl.revealPath("src/lib/nested");
    assert.equal(latestOpen.has("src"), true);
    assert.equal(latestOpen.has("src/lib"), true);
    assert.equal(latestOpen.has("src/lib/nested"), true);

    // Resolve pending directory listings — revealed directories MUST remain open!
    for (const resolveFn of resolvers.values()) resolveFn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(latestOpen.has("src"), true);
    assert.equal(latestOpen.has("src/lib"), true);
    assert.equal(latestOpen.has("src/lib/nested"), true);
    ctrl.deactivate();
  });
});
