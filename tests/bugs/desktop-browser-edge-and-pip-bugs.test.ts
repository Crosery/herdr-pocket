/**
 * Failing-First L3 TDD Bug Ledger & Real React SSR Regression Suite:
 * Desktop Browser Tab Index Badges (1..6), Top-Right AI Browser Floating PiP,
 * CEF 158 Update UI Reachability (Bugs #4 & #5), Chinese IME & Async Races.
 *
 * Paired contract & bug ledger:
 *   `tests/bugs/desktop-browser-edge-and-pip-bugs.md`
 * Paired desktop unit suites:
 *   `apps/desktop/test/browserTabBadgesAndPip.test.ts`
 *   `apps/desktop/test/browserImeAndAsyncRaces.test.ts`
 *
 * Run directly from repository root (standalone OR with apps/desktop loader):
 *   node --test tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Self-contained Desktop Module Loader (works standalone & with _loader.mjs)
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
      return { url: "herdr-desk-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-desk-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-desk-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-desk-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-desk-stub:")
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
    if (url === "herdr-desk-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-desk-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-desk-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-desk-stub:tauri-noop") {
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider, overlayStore } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { liveStore } = await import("../../apps/desktop/src/lib/store.ts");
const { ingestPortalStreamEvent, resetPortalClientStateForTest } = await import(
  "../../apps/desktop/src/lib/portalClient.ts"
);
const { browserHubCacheStore } = await import("../../apps/desktop/src/components/BrowserSpacesHub.tsx");
const { shellStore } = await import("../../apps/desktop/src/shell/shellStore.ts");

// ---------------------------------------------------------------------------
// Helpers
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

function parseTsx(source: string, fileName: string): import("typescript").SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
}

function extractDeclText(source: string, fileName: string, name: string): string | null {
  const sf = parseTsx(source, fileName);
  let found: string | null = null;
  const visit = (node: import("typescript").Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function assertCleanPocketHtml(html: string, label: string): void {
  assert.equal(
    /\p{Extended_Pictographic}/u.test(html),
    false,
    `${label} must contain zero emojis`,
  );
  assert.equal(
    /<select\b(?![^>]*aria-hidden="true")/i.test(html),
    false,
    `${label} must not render native <select>`,
  );
  assert.equal(
    /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i.test(html),
    false,
    `${label} must not render native OS checkbox/radio/range/color/date input`,
  );
}

function makePages(count: number, activeOneBased = 1) {
  return Array.from({ length: count }, (_, idx) => ({
    label: `p${idx + 1}`,
    title: `Page ${idx + 1}`,
    url: `https://docs.example.com/page-${idx + 1}`,
    active: idx + 1 === activeOneBased,
  }));
}

function resetDesktopStores(): void {
  resetPortalClientStateForTest();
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
    palette: false,
    peek: null,
    browserHubOpen: false,
  });
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-a": {
        id: "host-a",
        name: "workstation",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
    },
    agents: {},
    spaces: {},
    direct: {},
    directMeta: {},
    hostProbeRttMs: {},
    rev: 1,
  });
  browserHubCacheStore.set({
    spacesByHost: {},
    enabledByHost: {},
    updatedAt: 0,
  });
}

afterEach(() => {
  resetDesktopStores();
});

// ---------------------------------------------------------------------------
// BUG-DESK-BADGE-001: Real React SSR of <BrowserTabIndexStrip />
// ---------------------------------------------------------------------------

describe("BUG-DESK-BADGE-001: Real React SSR mount of <BrowserTabIndexStrip /> (1..6 pills + overflow + AI dot)", () => {
  test("BUG-DESK-BADGE-001a: renders clickable 1..6 pills, +2 overflow, active marker, pulsing AI dot, and zero emojis", async () => {
    const stripPath = repoPath("apps/desktop/src/components/BrowserTabIndexStrip.tsx");
    assert.ok(
      existsSync(stripPath),
      "Missing apps/desktop/src/components/BrowserTabIndexStrip.tsx",
    );

    const mod = (await import(pathToFileURL(stripPath).href)) as {
      BrowserTabIndexStrip?: React.ComponentType<Record<string, unknown>>;
    };
    assert.equal(
      typeof mod.BrowserTabIndexStrip,
      "function",
      "BrowserTabIndexStrip.tsx must export BrowserTabIndexStrip component",
    );

    const html = renderToStaticMarkup(
      React.createElement(mod.BrowserTabIndexStrip, {
        pages: makePages(8, 3),
        maxVisible: 6,
        aiWorking: true,
        onSelectPage: () => {},
      }),
    );

    for (let i = 1; i <= 6; i += 1) {
      assert.match(
        html,
        new RegExp(`data-tab-index="${i}"`),
        `<BrowserTabIndexStrip /> must render clickable pill with data-tab-index="${i}"`,
      );
    }
    assert.doesNotMatch(
      html,
      /data-tab-index="7"/,
      "<BrowserTabIndexStrip /> must cap visible pills to maxVisible (6)",
    );
    assert.match(html, /\+2/, "<BrowserTabIndexStrip /> must render +2 overflow badge for 8 pages");
    assert.match(
      html,
      /(?:data-tab-index="3"[^>]*(?:is-active|aria-current|aria-pressed="true"|aria-selected="true")|(?:is-active|aria-current|aria-pressed="true"|aria-selected="true")[^>]*data-tab-index="3")/,
      "<BrowserTabIndexStrip /> must mark active pill #3 with active class or ARIA state",
    );
    assert.match(
      html,
      /(?:pulse|ai-dot|is-ai-working|is-working)/,
      "<BrowserTabIndexStrip /> must render a pulsing AI dot when aiWorking is true",
    );
    assertCleanPocketHtml(html, "<BrowserTabIndexStrip /> SSR output");

    // Single-page space still renders pill [1]
    const singleHtml = renderToStaticMarkup(
      React.createElement(mod.BrowserTabIndexStrip, {
        pages: makePages(1, 1),
        aiWorking: false,
        onSelectPage: () => {},
      }),
    );
    assert.match(singleHtml, /data-tab-index="1"/, "<BrowserTabIndexStrip /> must render pill 1 even for a 1-page space");
    assertCleanPocketHtml(singleHtml, "<BrowserTabIndexStrip /> single-page SSR output");
  });
});

// ---------------------------------------------------------------------------
// BUG-DESK-PIP-001: Real React SSR of <AiBrowserFloatingPiP />
// ---------------------------------------------------------------------------

describe("BUG-DESK-PIP-001: Real React SSR mount & guardrails of <AiBrowserFloatingPiP />", () => {
  test("BUG-DESK-PIP-001a: renders top-right PiP for unattributed CLI ai-2 with 1..6 pills, status pill, controls, PortalRemoteStage without onViewportChange, and zero emojis", async () => {
    const pipPath = repoPath("apps/desktop/src/components/AiBrowserFloatingPiP.tsx");
    assert.ok(
      existsSync(pipPath),
      "Missing apps/desktop/src/components/AiBrowserFloatingPiP.tsx",
    );

    const mod = (await import(pathToFileURL(pipPath).href)) as {
      AiBrowserFloatingPiP?: React.ComponentType<Record<string, unknown>>;
    };
    assert.equal(
      typeof mod.AiBrowserFloatingPiP,
      "function",
      "AiBrowserFloatingPiP.tsx must export AiBrowserFloatingPiP component",
    );

    resetDesktopStores();
    const ai2Item = {
      id: "ptl-aib-ai-2",
      hostId: "host-a",
      kind: "browser" as const,
      title: "OAuth 调研",
      url: "https://docs.example.com/guide",
      canInteract: true,
      aiBrowserSpaceId: "ai-2",
      aiBrowserPageLabel: "p2",
      aiBrowserOwnership: "agentWorking" as const,
      aiBrowserPages: makePages(8, 2),
      createdAt: 1000,
      updatedAt: 2000,
    };
    ingestPortalStreamEvent(
      { kind: "portal_event", action: "opened", item: ai2Item as never, at: 1000 },
      "host-a",
    );

    const workingHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(mod.AiBrowserFloatingPiP, {}),
      ),
    );

    assert.ok(workingHtml.length > 50, "<AiBrowserFloatingPiP /> must render expanded live card for CLI unattributed ai-2");
    for (let i = 1; i <= 6; i += 1) {
      assert.match(
        workingHtml,
        new RegExp(`data-tab-index="${i}"`),
        `<AiBrowserFloatingPiP /> must render clickable page pill ${i} via <BrowserTabIndexStrip />`,
      );
    }
    assert.match(workingHtml, /\+2/, "<AiBrowserFloatingPiP /> must render +2 overflow count for 8 pages");
    assert.match(workingHtml, /AI 操作中/, '<AiBrowserFloatingPiP /> must show status pill "AI 操作中" when agentWorking');
    assert.match(workingHtml, /OAuth 调研|docs\.example\.com/, "<AiBrowserFloatingPiP /> must show active title or URL");
    assert.match(workingHtml, /展开标签/, '<AiBrowserFloatingPiP /> must provide 1-click "展开标签" button');
    assert.match(workingHtml, /接管/, '<AiBrowserFloatingPiP /> must provide 1-click "接管" button');
    assert.match(workingHtml, /收起/, '<AiBrowserFloatingPiP /> must provide "收起" control');
    assert.match(workingHtml, /关闭浮窗/, '<AiBrowserFloatingPiP /> must provide "关闭浮窗" control');
    assert.match(workingHtml, /class="portal-stage/, "<AiBrowserFloatingPiP /> must mount <PortalRemoteStage /> inside PiP");
    assertCleanPocketHtml(workingHtml, "<AiBrowserFloatingPiP /> agentWorking SSR output");

    // Handoff status pill check
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "updated",
        item: { ...ai2Item, aiBrowserOwnership: "agentHandoff" as const, updatedAt: 3000 } as never,
        at: 3000,
      },
      "host-a",
    );
    const handoffHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(mod.AiBrowserFloatingPiP, {}),
      ),
    );
    assert.match(handoffHtml, /等你接管/, '<AiBrowserFloatingPiP /> must show status pill "等你接管" when agentHandoff');
    assertCleanPocketHtml(handoffHtml, "<AiBrowserFloatingPiP /> agentHandoff SSR output");

    // Source & CSS contracts: top-right anchor + PortalRemoteStage WITHOUT onViewportChange
    const pipSrc = readRepoText("apps/desktop/src/components/AiBrowserFloatingPiP.tsx");
    const pipCss = readOptionalRepoText("apps/desktop/src/styles/ai-browser-pip.css");
    const combined = `${pipSrc}\n${pipCss}`;

    assert.match(pipSrc, /<PortalRemoteStage\b/, "AiBrowserFloatingPiP.tsx must render <PortalRemoteStage />");
    const stageTagMatch = /<PortalRemoteStage\b[\s\S]*?\/>/.exec(pipSrc);
    assert.ok(stageTagMatch, "Expected <PortalRemoteStage ... /> JSX element in AiBrowserFloatingPiP.tsx");
    assert.doesNotMatch(
      stageTagMatch[0]!,
      /\bonViewportChange\s*=/,
      "AiBrowserFloatingPiP.tsx MUST omit onViewportChange on <PortalRemoteStage /> so the mini PiP never shrinks Agent CDP viewport",
    );
    assert.match(combined, /position\s*:\s*["']?absolute["']?/, "AiBrowserFloatingPiP must anchor with position: absolute inside .v3-main");
    assert.match(combined, /top\s*:\s*10(?:px)?\b/, "AiBrowserFloatingPiP must anchor at top: 10px");
    assert.match(combined, /right\s*:\s*12(?:px)?\b/, "AiBrowserFloatingPiP must anchor at right: 12px");
  });
});

// ---------------------------------------------------------------------------
// BUG-DESK-AIB-001: <AiBrowserTabPane /> SSR 1..6 Strip + CEF Upgrade Bug #4
// ---------------------------------------------------------------------------

describe("BUG-DESK-AIB-001: AiBrowserTabPane SSR 1..6 strip, WebPane parity, and reachable CEF 158 update UI", () => {
  test("BUG-DESK-AIB-001a: Real React SSR mount of <AiBrowserTabPane /> renders top-right 1..6 strip from live portal pages", async () => {
    resetDesktopStores();
    const pages = makePages(8, 2);
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: {
          id: "ptl-aib-ai-2",
          hostId: "host-a",
          kind: "browser",
          title: "AI 调研",
          url: "https://docs.example.com/page-2",
          canInteract: true,
          aiBrowserSpaceId: "ai-2",
          aiBrowserPageLabel: "p2",
          aiBrowserOwnership: "agentWorking",
          aiBrowserPages: pages,
          createdAt: 1000,
          updatedAt: 2000,
        } as never,
        at: 1000,
      },
      "host-a",
    );
    browserHubCacheStore.set({
      spacesByHost: {
        "host-a": [
          {
            id: "ai-2",
            name: "AI 调研",
            kind: "ai",
            ownership: "agentWorking",
            pages,
          },
        ],
      },
      enabledByHost: { "host-a": true },
      updatedAt: 2000,
    });

    const { AiBrowserTabPane } = await import("../../apps/desktop/src/components/AiBrowserTabPane.tsx");
    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(AiBrowserTabPane, {
          hostId: "host-a",
          spaceId: "ai-2",
          title: "AI 调研",
        }),
      ),
    );

    assertCleanPocketHtml(html, "<AiBrowserTabPane /> SSR output");
    for (let i = 1; i <= 6; i += 1) {
      assert.match(
        html,
        new RegExp(`data-tab-index="${i}"`),
        `<AiBrowserTabPane /> top-right toolbar must render <BrowserTabIndexStrip /> pill ${i}`,
      );
    }
    assert.match(html, /\+2/, "<AiBrowserTabPane /> top-right strip must render +2 overflow badge for 8 pages");
  });

  test("BUG-DESK-AIB-001b: CEF upgrade bug #4 — 更新 CEF 158 内核 remains reachable when installed && running && needsUpdate, plus subtab index badges in AiBrowserTabPane & WorkbenchView", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const sf = parseTsx(aibSrc, "AiBrowserTabPane.tsx");

    // 1. CEF upgrade bug #4: find "更新 CEF 158 内核" in AST and prove it is NOT trapped in cefReady's else-branch
    const cefReadyDecl = extractDeclText(aibSrc, "AiBrowserTabPane.tsx", "cefReady");
    assert.ok(cefReadyDecl, "AiBrowserTabPane.tsx must define cefReady");
    const cefReadyExcludesUpdate = /!\s*cefStatus\?\.needsUpdate|!\s*cefStatus\.needsUpdate/.test(cefReadyDecl);

    let updateBtnNode: import("typescript").Node | null = null;
    const findUpdateBtn = (node: import("typescript").Node) => {
      if (updateBtnNode) return;
      if (ts.isStringLiteral(node) && node.text.includes("更新 CEF 158 内核")) {
        updateBtnNode = node;
        return;
      }
      if (ts.isJsxText(node) && node.text.includes("更新 CEF 158 内核")) {
        updateBtnNode = node;
        return;
      }
      ts.forEachChild(node, findUpdateBtn);
    };
    findUpdateBtn(sf);
    assert.ok(updateBtnNode, 'AiBrowserTabPane.tsx must render "更新 CEF 158 内核" action');

    let trappedInCefReadyElse = false;
    let cur: import("typescript").Node | undefined = updateBtnNode;
    while (cur && cur.parent) {
      const parent: import("typescript").Node = cur.parent;
      if (ts.isConditionalExpression(parent) && parent.whenFalse === cur) {
        const condText = parent.condition.getText(sf);
        if (/\bcefReady\b/.test(condText)) {
          trappedInCefReadyElse = true;
          break;
        }
      }
      cur = parent;
    }

    assert.ok(
      !trappedInCefReadyElse || cefReadyExcludesUpdate,
      'CEF upgrade bug #4: "更新 CEF 158 内核" is unreachable when installed && running && needsUpdate because it sits inside `cefReady ? ... : ...` while `cefReady` is true for stale running CEF',
    );

    // 2. Subtab 1..N badges and Mod+Alt+1..9 wiring in AiBrowserTabPane & WorkbenchView
    assert.match(aibSrc, /aib-subtab-idx/, "AiBrowserTabPane.tsx subtabs must render visible 1..N index badge (.aib-subtab-idx)");
    assert.match(aibSrc, /browser\.selectSubTab:/, "AiBrowserTabPane.tsx must wire browser.selectSubTab:N shortcut");

    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    assert.match(wbSrc, /<BrowserTabIndexStrip\b/, "WorkbenchView.tsx (WebPane) must render top-right <BrowserTabIndexStrip />");
    assert.match(wbSrc, /aib-subtab-idx/, "WorkbenchView.tsx (WebPane) subtabs must render visible 1..N index badge (.aib-subtab-idx)");

    const ctrlSrc = readRepoText("apps/desktop/src/lib/useBrowserParityController.ts");
    assert.match(
      `${wbSrc}\n${ctrlSrc}`,
      /browser\.selectSubTab:/,
      "WebPane / useBrowserParityController must wire browser.selectSubTab:N shortcut",
    );
  });
});

// ---------------------------------------------------------------------------
// BUG-DESK-SHELL-001: ShellWork, AgentsView, SessionPortalPiP & Hub Seams
// ---------------------------------------------------------------------------

describe("BUG-DESK-SHELL-001: ShellWork top-right PiP mount, excludeAiBrowser dedup, and topbar browser badge", () => {
  test("BUG-DESK-SHELL-001a: ShellWork mounts <AiBrowserFloatingPiP /> inside .v3-main, passes excludeAiBrowser to SessionPortalPiP, updates topbar badge, and keeps all protected-test invariants intact", () => {
    const shellSrc = readRepoText("apps/desktop/src/shell/ShellWork.tsx");
    const agentsSrc = readRepoText("apps/desktop/src/views/AgentsView.tsx");
    const pipSrc = readRepoText("apps/desktop/src/components/SessionPortalPiP.tsx");
    const hubSrc = readRepoText("apps/desktop/src/components/BrowserSpacesHub.tsx");
    const hubCss = readRepoText("apps/desktop/src/styles/browser-hub.css");

    // 1. ShellWork mounts <AiBrowserFloatingPiP inside .v3-main without violating portalAndToolUpdates.test.ts
    const v3MainIdx = shellSrc.indexOf('<div className="v3-main">');
    assert.ok(v3MainIdx >= 0, 'ShellWork.tsx must contain <div className="v3-main">');
    const v3MainSlice = shellSrc.slice(v3MainIdx, v3MainIdx + 2400);
    assert.match(
      v3MainSlice,
      /<AiBrowserFloatingPiP\b/,
      'ShellWork.tsx must mount <AiBrowserFloatingPiP /> inside <div className="v3-main">',
    );
    assert.doesNotMatch(shellSrc, /WorkspacePortalOverlay/, "Protected invariant: ShellWork.tsx must NOT reintroduce WorkspacePortalOverlay");
    assert.doesNotMatch(shellSrc, /workspaceWide/, "Protected invariant: ShellWork.tsx must NOT use workspaceWide");
    assert.match(shellSrc, /portalHost=\{portalHostPaneIds\.has\(item\.leaf\.id\)\}/, "Protected invariant: ShellWork.tsx must keep per-pane portalHost");

    // 2. AgentsView passes excludeAiBrowser to <SessionPortalPiP /> and SessionPortalPiP honors it (no duplicate PiP)
    assert.match(
      agentsSrc,
      /<SessionPortalPiP\b[\s\S]{0,400}\bexcludeAiBrowser\b/,
      "AgentsView.tsx must pass excludeAiBrowser to <SessionPortalPiP /> so AI browser spaces do not render two overlapping PiPs",
    );
    assert.match(
      pipSrc,
      /\bexcludeAiBrowser\b/,
      "SessionPortalPiP.tsx must accept and honor excludeAiBrowser prop",
    );
    assert.doesNotMatch(pipSrc, /workspaceWide/, "Protected invariant: SessionPortalPiP.tsx must NOT contain workspaceWide");
    assert.doesNotMatch(pipSrc, /!it\.agentKey/, "Protected invariant: SessionPortalPiP.tsx must NOT contain !it.agentKey");

    // 3. Top-right "浏览器" button shows neutral count when totalSpaces > 0 and pulsing dot when running > 0
    assert.match(
      shellSrc,
      /\bcountBrowserTopbarSummary\b/,
      "ShellWork.tsx must compute top-right browser summary via countBrowserTopbarSummary()",
    );
    assert.match(
      shellSrc,
      /is-neutral/,
      'ShellWork.tsx top-right "浏览器" badge must render neutral count (.is-neutral) when user spaces are open (totalSpaces > 0, running === 0)',
    );
    assert.match(
      `${shellSrc}\n${hubCss}`,
      /bhub-nav-pulse/,
      'ShellWork.tsx / browser-hub.css top-right "浏览器" badge must render pulsing indicator dot (.bhub-nav-pulse) when running > 0',
    );

    // 4. BrowserSpacesHub adds 1-based space index badge while preserving clean .bhub-preview & card DOM invariants
    assert.match(
      hubSrc,
      /bhub-space-idx/,
      "BrowserSpacesHub.tsx cards must render visible 1-based space index badge (.bhub-space-idx) outside .bhub-preview",
    );
    assert.doesNotMatch(hubSrc, /bhub-pages-chip/, "Protected invariant: BrowserSpacesHub.tsx must NOT overlay bhub-pages-chip inside .bhub-preview");
    assert.doesNotMatch(hubSrc, /bhub-host-tag/, "Protected invariant: BrowserSpacesHub.tsx must NOT overlay bhub-host-tag inside .bhub-preview");
  });
});

// ---------------------------------------------------------------------------
// BUG-DESK-CEF-005: PluginsPane.tsx null-cefStatus race (CEF upgrade bug #5)
// ---------------------------------------------------------------------------

describe("BUG-DESK-CEF-005: PluginsPane handleInstallPlugin awaits fresh cefEngineStatus when cefStatus is null", () => {
  test("BUG-DESK-CEF-005a: clicking Install on ai-browser before initial status resolves still fetches cefEngineStatus and triggers handleInstallCefRuntime", () => {
    const pluginsSrc = readRepoText("apps/desktop/src/views/settings/PluginsPane.tsx");
    const handleInstall = extractDeclText(pluginsSrc, "PluginsPane.tsx", "handleInstallPlugin");
    assert.ok(handleInstall, "PluginsPane.tsx must define handleInstallPlugin");

    assert.match(
      handleInstall,
      /\bcefEngineStatus\s*\(\s*\)/,
      "CEF upgrade bug #5: PluginsPane.handleInstallPlugin must await fresh native.cefEngineStatus() when cefStatus is still null instead of skipping handleInstallCefRuntime()",
    );
    assert.doesNotMatch(
      handleInstall,
      /if\s*\(\s*native\.cefSupported\(\)\s*&&\s*cefStatus\s*&&/,
      "PluginsPane.handleInstallPlugin must not gate CEF runtime install directly on possibly-null React state `cefStatus`",
    );
  });
});

// ---------------------------------------------------------------------------
// BUG-DESK-IME-RACE-001: Blocking L3 Repro for IME, Dogfood #3/#4/#5 & Markup Error
// ---------------------------------------------------------------------------

describe("BUG-DESK-IME-RACE-001: Blocking L3 desktop browser IME, single-flight, cursor dedup, and markup fallback invariants", () => {
  test("BUG-DESK-IME-RACE-001a: runtime IME helper & key handlers block Chinese composition hijacking", async () => {
    const uxMod = (await import("../../apps/desktop/src/lib/browserUx.ts")) as Record<string, unknown>;
    const markupMod = await import("../../apps/desktop/src/lib/browserMarkup.ts");

    const isImeComposingEvent = uxMod.isImeComposingEvent as
      | ((e: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }) => boolean)
      | undefined;
    assert.equal(typeof isImeComposingEvent, "function", "browserUx.ts must export isImeComposingEvent");
    assert.equal(isImeComposingEvent({ isComposing: true }), true);
    assert.equal(isImeComposingEvent({ keyCode: 229 }), true);
    assert.equal(isImeComposingEvent({ nativeEvent: { keyCode: 229 } }), true);
    assert.equal(isImeComposingEvent({ isComposing: false, keyCode: 13 }), false);

    // Handle global markup Escape during IME composition without cancelling text edit
    const withPendingText = markupMod.beginTextEdit(markupMod.createMarkupSession(), { x: 20, y: 20 });
    const res = markupMod.handleMarkupGlobalKeyDown(
      withPendingText,
      { key: "Escape", isMac: true, isComposing: true } as Parameters<typeof markupMod.handleMarkupGlobalKeyDown>[1],
    );
    assert.equal(res.action, "ignore", "handleMarkupGlobalKeyDown must ignore Escape when isComposing: true");
  });

  test("BUG-DESK-IME-RACE-001b: Dogfood #3/#4/#5 client + BrowserMarkupOverlay onError blocking invariants", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const stageSrc = readRepoText("apps/desktop/src/components/PortalRemoteStage.tsx");
    const markupSrc = readRepoText("apps/desktop/src/components/BrowserMarkupOverlay.tsx");

    assert.doesNotMatch(
      aibSrc,
      /viewportBackoffUntilRef\.current\s*=\s*Date\.now\(\)\s*\+\s*30_?000/,
      "Dogfood #3: AiBrowserTabPane must not enforce 30s global viewport blackout",
    );
    assert.match(
      aibSrc,
      /readOnly\s*:\s*true/,
      "Dogfood #4: AiBrowserTabPane hover/scroll eval probes must pass readOnly: true",
    );
    assert.doesNotMatch(
      stageSrc,
      /const\s+key\s*=\s*`[^`]*\$\{resolvedRemoteCursor\}`/,
      "Dogfood #5: PortalRemoteStage cursor diag dedup key must omit resolvedRemoteCursor",
    );
    assert.match(
      markupSrc,
      /<img\b[\s\S]{0,600}\bonError\s*=/,
      "B-UI-06: BrowserMarkupOverlay base screenshot <img> must define onError fallback handler",
    );
  });
});
