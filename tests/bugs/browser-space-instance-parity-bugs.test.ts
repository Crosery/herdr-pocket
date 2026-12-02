/**
 * Failing-First TDD Bug & Source-Contract Suite (`B-BSP-01`..`B-BSP-06`):
 * 1:1 Browser Instance <-> Browser Space parity, topbar +1 badge for every
 * user/AI browser tab, zero '0 个浏览器空间' Hub bug, zero false
 * '尚未开启 AI 浏览器引擎' banner, and Desktop <-> hostd config sync.
 *
 * Paired sanitized bug ledger:
 *   `tests/bugs/browser-space-instance-parity-bugs.md`
 * Paired desktop unit & SSR suite:
 *   `apps/desktop/test/browserSpaceInstanceParity.test.ts`
 *
 * Run standalone from repository root (zero external loader required):
 *   node --test tests/bugs/browser-space-instance-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Self-contained Desktop Module Loader (works standalone & across worktrees)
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
      return { url: "herdr-bsp-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-bsp-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-bsp-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-bsp-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-bsp-stub:")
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
    if (url === "herdr-bsp-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-bsp-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-bsp-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-bsp-stub:tauri-noop") {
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
const { defaultClientConfig } = await import("@herdr-pocket/protocol");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { BrowserSpacesHub, browserHubCacheStore } = await import(
  "../../apps/desktop/src/components/BrowserSpacesHub.tsx"
);
const { browserSpacesStore } = await import("../../apps/desktop/src/lib/browserSpaces.ts");
const { countBrowserTopbarSummary } = await import("../../apps/desktop/src/lib/browserTabBadges.ts");
const { clientConfigStore } = await import("../../apps/desktop/src/lib/config.ts");
const { localHostIdStore } = await import("../../apps/desktop/src/lib/fonts.ts");
const { resetPortalClientStateForTest } = await import("../../apps/desktop/src/lib/portalClient.ts");
const { liveStore } = await import("../../apps/desktop/src/lib/store.ts");
const {
  flushShellPersistenceNow,
  openAiBrowserTab,
  openNativeBrowserSpaceTab,
  openWebTab,
  setSelectedSpace,
  shellStore,
} = await import("../../apps/desktop/src/shell/shellStore.ts");

type CountTopbarSummaryFn = (
  portalItems: ReadonlyArray<Record<string, unknown>> | null | undefined,
  hubSpacesByHost: Record<string, ReadonlyArray<Record<string, unknown>>> | null | undefined,
  nativeSpaces: ReadonlyArray<Record<string, unknown>> | null | undefined,
  openShellTabs?: ReadonlyArray<Record<string, unknown>> | null,
) => {
  totalSpaces: number;
  totalPages: number;
  running: number;
  handoff: number;
};

const countTopbarSummary = countBrowserTopbarSummary as unknown as CountTopbarSummaryFn;

// ---------------------------------------------------------------------------
// AST & Source Helpers
// ---------------------------------------------------------------------------

function readRepoText(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

function parseTsx(source: string, fileName: string): import("typescript").SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
}

function extractDeclText(source: string, fileName: string, name: string): string | null {
  const sf = parseTsx(source, fileName);
  let found: string | null = null;
  const visit = (node: import("typescript").Node) => {
    if (found) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer
    ) {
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

/** Collects all named function/arrow declarations in a file for helper-indirection resolution. */
function collectNamedDeclMap(source: string, fileName: string): Map<string, string> {
  const sf = parseTsx(source, fileName);
  const decls = new Map<string, string>();
  const visit = (node: import("typescript").Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      !decls.has(node.name.text)
    ) {
      decls.set(node.name.text, source.slice(node.getStart(sf), node.getEnd()));
    } else if (ts.isFunctionDeclaration(node) && node.name && !decls.has(node.name.text)) {
      decls.set(node.name.text, source.slice(node.getStart(sf), node.getEnd()));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return decls;
}

/** Checks whether a handler directly calls `setConfig("plugins.aiBrowser", true)` / `syncAiBrowserState(true)` or delegates to an in-file helper that does. */
function bodyEnablesAiBrowserConfig(
  bodyText: string,
  allDecls: Map<string, string>,
  seen = new Set<string>(),
): boolean {
  if (/setConfig\s*\(\s*["']plugins\.aiBrowser["']\s*,\s*true\s*\)/.test(bodyText)) {
    return true;
  }
  if (/syncAiBrowserState\s*\(\s*true\s*\)/.test(bodyText)) {
    return true;
  }
  // Check any helper identifier invoked inside bodyText that itself enables plugins.aiBrowser
  const callRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(bodyText)) !== null) {
    const callee = match[1]!;
    if (seen.has(callee)) continue;
    const helperBody = allDecls.get(callee);
    if (!helperBody) continue;
    seen.add(callee);
    if (bodyEnablesAiBrowserConfig(helperBody, allDecls, seen)) {
      return true;
    }
  }
  return false;
}

function setClientAiBrowserConfig(enabled: boolean): void {
  const base = defaultClientConfig();
  clientConfigStore.set({
    loaded: true,
    config: {
      ...base,
      plugins: {
        ...base.plugins,
        aiBrowser: enabled,
      },
    },
    problems: [],
    path: null,
    error: null,
    native: false,
  });
}

function resetStores(): void {
  resetPortalClientStateForTest();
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
  flushShellPersistenceNow();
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
      "host-b": {
        id: "host-b",
        name: "buildbox",
        kind: "host",
        platform: "linux",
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
  localHostIdStore.set("host-a");
  browserHubCacheStore.set({
    spacesByHost: {},
    enabledByHost: {},
    updatedAt: 0,
  });
  browserSpacesStore.set({
    spaces: [],
    activeSpaceId: "",
    bookmarks: [],
  });
  setClientAiBrowserConfig(false);
}

function renderHubHtml(props?: {
  previewSpaces?: import("../../apps/desktop/src/components/BrowserSpacesHub.tsx").HubSpaceEntry[];
  disabledHostNames?: string[];
}): string {
  return renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(BrowserSpacesHub, props),
    ),
  );
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  resetStores();
});

// ---------------------------------------------------------------------------
// B-BSP-01: 1:1 Space Binding on openWebTab
// ---------------------------------------------------------------------------

describe("B-BSP-01: openWebTab 1:1 BrowserSpace binding contract", () => {
  test("B-BSP-01: openWebTab binds a non-empty browserSpaceId on WebTab and registers a matching user BrowserSpace in browserSpacesStore", () => {
    const wsA = "host-a\u0000workspaceA";
    setSelectedSpace(wsA, () => undefined);

    const ret = openWebTab("https://docs.example.com", "Docs");
    assert.equal(ret, undefined, "Protected contract: openWebTab must keep returning void");

    const tabs = shellStore.get().tabs;
    assert.equal(tabs.length, 1);
    const createdTab = tabs[0]!;
    assert.equal(createdTab.kind, "web");
    assert.equal(createdTab.spaceKey, wsA, "Protected contract: openWebTab must preserve selected spaceKey");
    assert.equal(
      typeof createdTab.browserSpaceId,
      "string",
      "B-BSP-01: openWebTab must bind a non-empty browserSpaceId onto the created WebTab (no orphan WebTab)",
    );
    assert.ok(
      (createdTab.browserSpaceId ?? "").trim().length > 0,
      "B-BSP-01: created WebTab.browserSpaceId must be non-empty",
    );

    const boundSpace = browserSpacesStore
      .get()
      .spaces.find((sp) => sp.id === createdTab.browserSpaceId);
    assert.ok(
      boundSpace,
      `B-BSP-01: openWebTab must register a matching BrowserSpace (${createdTab.browserSpaceId}) in browserSpacesStore`,
    );
    assert.equal(boundSpace.kind, "user");
    assert.equal(boundSpace.ownership, "user");
    assert.ok(
      boundSpace.tabs.some((t) => t.url === "https://docs.example.com" && t.title === "Docs"),
      "B-BSP-01: registered BrowserSpace must contain a tab recording the URL and title ('Docs')",
    );

    const shellStoreSrc = readRepoText("apps/desktop/src/shell/shellStore.ts");
    const openWebTabDecl = extractDeclText(shellStoreSrc, "shellStore.ts", "openWebTab");
    assert.ok(openWebTabDecl, "shellStore.ts must define openWebTab");
    assert.match(
      openWebTabDecl,
      /\b(?:createUserBrowserSpace|browserSpacesStore)\b/,
      "B-BSP-01: shellStore.openWebTab must create/register a matching BrowserSpace in browserSpacesStore",
    );
  });
});

// ---------------------------------------------------------------------------
// B-BSP-02: Multi-Place Display Deduplication = Strict 1:1
// ---------------------------------------------------------------------------

describe("B-BSP-02: multi-place browser display deduplication (strict 1:1)", () => {
  test("B-BSP-02: same AI or native space displayed across 2 workspaces + split pane counts as 1 in topbar and Hub; distinct 2nd instance increments 1 -> 2", () => {
    const wsA = "host-a\u0000workspaceA";
    const wsB = "host-a\u0000workspaceB";
    const wsC = "host-a\u0000workspaceC";
    const lookup = () => undefined;

    // 1. AI browser space host-a:ai-1 shown in Workspace A, Workspace B, and inside a split pane in Workspace C
    setSelectedSpace(wsA, lookup);
    openAiBrowserTab("host-a", "ai-1", "AI 调研", { spaceKey: wsA });
    setSelectedSpace(wsB, lookup);
    openAiBrowserTab("host-a", "ai-1", "AI 调研", { spaceKey: wsB });
    shellStore.set((s) => ({
      ...s,
      tabs: [
        ...s.tabs,
        {
          id: "tab-split-ai",
          kind: "agent",
          agentKey: "host-a/hc:c1",
          split: {
            focusedPaneId: "p-aib",
            root: {
              type: "split",
              id: "r-ai",
              axis: "row",
              weight: 1,
              children: [
                { type: "leaf", id: "p-ag", weight: 1, content: { kind: "agent", agentKey: "host-a/hc:c1" } },
                {
                  type: "leaf",
                  id: "p-aib",
                  weight: 1,
                  content: {
                    kind: "ai-browser",
                    hostId: "host-a",
                    spaceId: "ai-1",
                    title: "AI 调研",
                    spaceKey: wsC,
                  },
                },
              ],
            },
          },
        },
      ],
    }));

    const aiOneSummary = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      aiOneSummary.totalSpaces,
      1,
      "B-BSP-02: same host-a:ai-1 displayed in 2 workspaces + 1 split pane must count as exactly 1 space",
    );

    const aiOneHubHtml = renderHubHtml();
    assert.match(
      aiOneHubHtml,
      /data-testid="browser-spaces-hub"/,
      "B-BSP-02: BrowserSpacesHub must render Hub surface in Node SSR",
    );
    assert.match(
      aiOneHubHtml,
      /class="bhub-title">1 个浏览器空间<\/h2>/,
      "B-BSP-02: BrowserSpacesHub must deduplicate same host-a:ai-1 across 2 workspaces + split pane to '1 个浏览器空间'",
    );

    // Opening a second distinct AI browser space increments 1 -> 2 (+1)
    openAiBrowserTab("host-a", "ai-2", "OAuth 调试", { spaceKey: wsA });
    const aiTwoSummary = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      aiTwoSummary.totalSpaces,
      2,
      "B-BSP-02: opening a second distinct AI browser space must increment totalSpaces from 1 -> 2 (+1)",
    );

    // 2. Native web space bs-shared displayed in 2 workspaces + 1 split pane -> counts as 1
    resetStores();
    setSelectedSpace(wsA, lookup);
    openNativeBrowserSpaceTab("bs-shared", "https://docs.example.com", "文档空间", {
      webId: "w-shared",
      spaceKey: wsA,
    });
    setSelectedSpace(wsB, lookup);
    openNativeBrowserSpaceTab("bs-shared", "https://docs.example.com", "文档空间", {
      webId: "w-shared",
      spaceKey: wsB,
    });
    shellStore.set((s) => ({
      ...s,
      tabs: [
        ...s.tabs,
        {
          id: "tab-split-web",
          kind: "agent",
          agentKey: "host-a/hc:c2",
          split: {
            focusedPaneId: "p-web",
            root: {
              type: "split",
              id: "r-web",
              axis: "row",
              weight: 1,
              children: [
                { type: "leaf", id: "p-ag2", weight: 1, content: { kind: "agent", agentKey: "host-a/hc:c2" } },
                {
                  type: "leaf",
                  id: "p-web",
                  weight: 1,
                  content: {
                    kind: "web",
                    webId: "w-shared",
                    browserSpaceId: "bs-shared",
                    url: "https://docs.example.com",
                    title: "文档空间",
                    spaceKey: wsC,
                  },
                },
              ],
            },
          },
        },
      ],
    }));

    const nativeOneSummary = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      nativeOneSummary.totalSpaces,
      1,
      "B-BSP-02: same native browserSpaceId displayed in 2 workspaces + 1 split pane must count as exactly 1 space",
    );

    const nativeOneHubHtml = renderHubHtml();
    assert.match(
      nativeOneHubHtml,
      /class="bhub-title">1 个浏览器空间<\/h2>/,
      "B-BSP-02: BrowserSpacesHub must deduplicate same native browserSpaceId across 2 workspaces + split pane to '1 个浏览器空间'",
    );

    // Opening a second distinct native browser space increments 1 -> 2 (+1)
    openNativeBrowserSpaceTab("bs-second", "https://portal.example.com", "示例门户", {
      webId: "w-second",
      spaceKey: wsA,
    });
    const nativeTwoSummary = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      nativeTwoSummary.totalSpaces,
      2,
      "B-BSP-02: opening a second distinct native browser space must increment totalSpaces from 1 -> 2 (+1)",
    );

    // Protected contract: 3-arg countBrowserTopbarSummary remains backward-compatible
    assert.deepEqual(countBrowserTopbarSummary([], {}, []), {
      totalSpaces: 0,
      totalPages: 0,
      running: 0,
      handoff: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// B-BSP-03: Topbar Badge +1 for Every User OR AI Instance
// ---------------------------------------------------------------------------

describe("B-BSP-03: topbar badge +1 for every user or AI browser instance", () => {
  test("B-BSP-03a: countBrowserTopbarSummary returns totalSpaces === 1 for open ai-browser or web tab even with empty hostd cache", () => {
    // AI browser tab opened while hostd cache is empty & plugins.aiBrowser was off
    openAiBrowserTab("host-a", "ai-1", "Example");
    const aiOnly = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      aiOnly.totalSpaces,
      1,
      "B-BSP-03: open ai-browser tab with empty hostd cache must yield totalSpaces === 1 (never 0)",
    );

    // Native web tab opened via openWebTab
    resetStores();
    openWebTab("https://docs.example.com", "Docs");
    const webOnly = countTopbarSummary([], {}, [], shellStore.get().tabs);
    assert.equal(
      webOnly.totalSpaces,
      1,
      "B-BSP-03: open web tab must yield totalSpaces === 1 (never 0)",
    );

    // Combined: AI running 1 space + user opens 1 distinct web tab -> running: 1, totalSpaces: 2
    const combined = countTopbarSummary(
      [
        {
          id: "ptl-aib-ai-9",
          hostId: "host-a",
          kind: "browser",
          title: "AI Task",
          aiBrowserSpaceId: "ai-9",
          aiBrowserOwnership: "agentWorking",
          aiBrowserPages: [{ label: "p1", title: "Task", url: "https://portal.example.com/", active: true }],
        },
      ],
      {},
      browserSpacesStore.get().spaces as unknown as ReadonlyArray<Record<string, unknown>>,
      shellStore.get().tabs,
    );
    assert.equal(combined.running, 1);
    assert.equal(
      combined.totalSpaces,
      2,
      "B-BSP-03: 1 AI running space + 1 user web space must yield totalSpaces === 2",
    );
  });

  test("B-BSP-03b: ShellWork.tsx passes open shell tabs to countBrowserTopbarSummary and renders total spaces on topbar badge even when browserRunningCount > 0", () => {
    const shellSrc = readRepoText("apps/desktop/src/shell/ShellWork.tsx");
    const sf = parseTsx(shellSrc, "ShellWork.tsx");

    // 1. Locate countBrowserTopbarSummary(...) call and enclosing useMemo dependency array
    let summaryCall: import("typescript").CallExpression | null = null;
    let summaryUseMemoDeps: string | null = null;

    const visitSummary = (node: import("typescript").Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "countBrowserTopbarSummary"
      ) {
        summaryCall = node;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "useMemo" &&
        node.arguments.length >= 2 &&
        shellSrc.slice(node.getStart(sf), node.getEnd()).includes("countBrowserTopbarSummary(")
      ) {
        summaryUseMemoDeps = shellSrc.slice(node.arguments[1]!.getStart(sf), node.arguments[1]!.getEnd());
      }
      ts.forEachChild(node, visitSummary);
    };
    visitSummary(sf);

    assert.ok(summaryCall, "ShellWork.tsx must call countBrowserTopbarSummary(...)");
    const callExpr = summaryCall as import("typescript").CallExpression;
    assert.ok(
      callExpr.arguments.length >= 4,
      `B-BSP-03: ShellWork.tsx must pass open shell tabs as the 4th argument to countBrowserTopbarSummary(...) (found ${callExpr.arguments.length} args)`,
    );
    const fourthArgText = shellSrc.slice(callExpr.arguments[3]!.getStart(sf), callExpr.arguments[3]!.getEnd());
    assert.match(
      fourthArgText,
      /\btabs\b/,
      `B-BSP-03: 4th argument to countBrowserTopbarSummary must pass ShellTabs 'tabs' (got: ${fourthArgText})`,
    );
    assert.ok(summaryUseMemoDeps, "ShellWork.tsx must wrap countBrowserTopbarSummary in useMemo with deps");
    assert.match(
      summaryUseMemoDeps,
      /\btabs\b/,
      "B-BSP-03: browserTopbarSummary useMemo dependency array must include 'tabs'",
    );

    // 2. Inspect the topbar badge rendered in the `browserRunningCount > 0 ? (...) : ...` branch
    let runningBadgeExprText: string | null = null;
    const visitBadge = (node: import("typescript").Node) => {
      if (runningBadgeExprText) return;
      if (ts.isConditionalExpression(node)) {
        const condText = shellSrc.slice(node.condition.getStart(sf), node.condition.getEnd()).trim();
        const whenTrueText = shellSrc.slice(node.whenTrue.getStart(sf), node.whenTrue.getEnd());
        if (/\bbrowserRunningCount\s*>\s*0\b/.test(condText) && whenTrueText.includes("bhub-nav-badge")) {
          runningBadgeExprText = whenTrueText;
          return;
        }
      }
      ts.forEachChild(node, visitBadge);
    };
    visitBadge(sf);

    assert.ok(
      runningBadgeExprText,
      "ShellWork.tsx must render .bhub-nav-badge in the browserRunningCount > 0 branch",
    );
    assert.doesNotMatch(
      runningBadgeExprText,
      /\{\s*browserRunningCount\s*\}/,
      "B-BSP-03: topbar badge in browserRunningCount > 0 branch must NOT render bare {browserRunningCount} (which hides additional user spaces)",
    );

    // Verify rendered expression references totalSpaces directly or via a local variable combining totalSpaces & browserRunningCount
    const shellTabsDecl = extractDeclText(shellSrc, "ShellWork.tsx", "ShellTabs") ?? shellSrc;
    const directTotalMatch = /\bbrowserTopbarSummary\.totalSpaces\b/.test(runningBadgeExprText);
    const exprMatches = [...runningBadgeExprText.matchAll(/\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\}/g)].map(
      (m) => m[1]!,
    );
    const viaDerivedVar = exprMatches.some((ident) => {
      const def = extractDeclText(shellTabsDecl, "ShellWork.tsx", ident);
      return Boolean(def && /\bbrowserTopbarSummary\.totalSpaces\b/.test(def));
    });
    assert.ok(
      directTotalMatch || viaDerivedVar,
      "B-BSP-03: topbar badge when browserRunningCount > 0 must render total space count (e.g. Math.max(browserTopbarSummary.totalSpaces, browserRunningCount))",
    );

    // Protected invariants from desktop-browser-edge-and-pip-bugs.test.ts
    assert.match(shellSrc, /is-neutral/, "Protected invariant: keep .is-neutral topbar badge class");
    assert.match(shellSrc, /bhub-nav-pulse/, "Protected invariant: keep .bhub-nav-pulse running indicator");
  });
});

// ---------------------------------------------------------------------------
// B-BSP-04: Hub NEVER Shows '0 个浏览器空间' While a Browser Tab Is Open
// ---------------------------------------------------------------------------

describe("B-BSP-04: BrowserSpacesHub never shows '0 个浏览器空间' while a browser tab is open", () => {
  test("B-BSP-04: Hub SSR shows open ai-browser tab with empty cache, deduplicates 2 workspaces to 1, and counts 1 ai-browser + 1 web tab as 2", () => {
    const wsA = "host-a\u0000workspaceA";
    const wsB = "host-a\u0000workspaceB";
    const lookup = () => undefined;

    // 1. Empty browserHubCacheStore + empty browserSpacesStore + 1 open ai-browser tab
    setSelectedSpace(wsA, lookup);
    openAiBrowserTab("host-a", "ai-1", "示例视频站", { spaceKey: wsA });

    const singleHtml = renderHubHtml();
    assert.match(
      singleHtml,
      /data-testid="browser-spaces-hub"/,
      "B-BSP-04: <BrowserSpacesHub /> must render Hub content in Node SSR without requiring previewSpaces",
    );
    assert.match(
      singleHtml,
      /class="bhub-title">1 个浏览器空间<\/h2>/,
      "B-BSP-04: Hub must show '1 个浏览器空间' when 1 ai-browser tab is open and cache is empty",
    );
    assert.doesNotMatch(
      singleHtml,
      /0 个浏览器空间/,
      "B-BSP-04: Hub must NEVER show '0 个浏览器空间' while a browser tab is open",
    );
    assert.ok(
      singleHtml.includes("示例视频站"),
      "B-BSP-04: Hub must display the open ai-browser tab title '示例视频站'",
    );
    assert.equal(/\p{Extended_Pictographic}/u.test(singleHtml), false, "Hub must contain zero emojis");

    // 2. Same host-a:ai-1 opened in 2 workspaces -> still 1 space
    setSelectedSpace(wsB, lookup);
    openAiBrowserTab("host-a", "ai-1", "示例视频站", { spaceKey: wsB });
    assert.equal(shellStore.get().tabs.length, 2);

    const dedupHtml = renderHubHtml();
    assert.match(
      dedupHtml,
      /class="bhub-title">1 个浏览器空间<\/h2>/,
      "B-BSP-04: 2 workspace tabs referencing the same host-a:ai-1 must still render '1 个浏览器空间'",
    );
    const dedupCardMatches = dedupHtml.match(/<article class="bhub-card/g) ?? [];
    assert.equal(dedupCardMatches.length, 1, "B-BSP-04: duplicate workspace views of ai-1 must render exactly 1 card");

    // 3. Add 1 web tab -> 1 ai-browser + 1 web tab renders '2 个浏览器空间'
    openWebTab("https://docs.example.com", "示例文档", { spaceKey: wsA });
    const twoHtml = renderHubHtml();
    assert.match(
      twoHtml,
      /class="bhub-title">2 个浏览器空间<\/h2>/,
      "B-BSP-04: 1 ai-browser tab + 1 web tab must render '2 个浏览器空间'",
    );
    const twoCardMatches = twoHtml.match(/<article class="bhub-card/g) ?? [];
    assert.equal(twoCardMatches.length, 2, "B-BSP-04: 1 ai-browser + 1 web space must render exactly 2 cards");
  });
});

// ---------------------------------------------------------------------------
// B-BSP-05: Zero False '尚未开启 AI 浏览器引擎' Banner When Local Active
// ---------------------------------------------------------------------------

describe("B-BSP-05: zero false '尚未开启 AI 浏览器引擎' banner when local AI/CEF browser is active", () => {
  test("B-BSP-05: suppresses false disabled banner for active local host while keeping remote disabled host and disabledHostNames override intact", () => {
    // 1. Local host-a has stale enabledByHost: false, BUT has an open local ai-browser tab
    localHostIdStore.set("host-a");
    browserHubCacheStore.set({
      spacesByHost: {},
      enabledByHost: { "host-a": false },
      updatedAt: 100,
    });
    openAiBrowserTab("host-a", "ai-1", "示例视频站");

    const localTabHtml = renderHubHtml();
    assert.match(
      localTabHtml,
      /data-testid="browser-spaces-hub"/,
      "B-BSP-05: <BrowserSpacesHub /> must render Hub markup in Node SSR",
    );
    assert.doesNotMatch(
      localTabHtml,
      /workstation[^<]*尚未开启 AI 浏览器引擎/,
      "B-BSP-05: local host 'workstation' with an open ai-browser tab must NOT show false '尚未开启 AI 浏览器引擎' banner",
    );
    assert.doesNotMatch(
      localTabHtml,
      /尚未开启 AI 浏览器引擎/,
      "B-BSP-05: no disabled banner should appear when only the active local host had stale enabledByHost: false",
    );

    // 2. Local host-a has no open tab, stale enabledByHost: false, BUT clientConfigStore has plugins.aiBrowser: true
    resetStores();
    localHostIdStore.set("host-a");
    setClientAiBrowserConfig(true);
    browserHubCacheStore.set({
      spacesByHost: {},
      enabledByHost: { "host-a": false },
      updatedAt: 200,
    });

    const localCfgHtml = renderHubHtml();
    assert.match(localCfgHtml, /data-testid="browser-spaces-hub"/);
    assert.doesNotMatch(
      localCfgHtml,
      /尚未开启 AI 浏览器引擎/,
      "B-BSP-05: local host with clientConfigStore plugins.aiBrowser === true must NOT show false '尚未开启 AI 浏览器引擎' banner",
    );

    // 3. Remote host-b ('buildbox') has enabledByHost: false (and no open tab) while local host-a is active
    browserHubCacheStore.set({
      spacesByHost: {},
      enabledByHost: { "host-a": false, "host-b": false },
      updatedAt: 300,
    });

    const mixedHtml = renderHubHtml();
    assert.match(mixedHtml, /data-testid="browser-spaces-hub"/);
    assert.match(
      mixedHtml,
      /buildbox\s+尚未开启 AI 浏览器引擎/,
      "B-BSP-05: remote host 'buildbox' with enabledByHost: false and no open tab MUST still appear in the disabled banner",
    );
    assert.doesNotMatch(
      mixedHtml,
      /workstation[^<]*尚未开启 AI 浏览器引擎/,
      "B-BSP-05: active local host 'workstation' must remain excluded from the mixed disabled banner",
    );

    // 4. Protected contract: explicit disabledHostNames override prop still works
    const overrideHtml = renderHubHtml({ previewSpaces: [], disabledHostNames: ["workstation"] });
    assert.match(
      overrideHtml,
      /workstation\s+尚未开启 AI 浏览器引擎/,
      "Protected contract: BrowserSpacesHub disabledHostNames override prop must continue rendering",
    );
  });
});

// ---------------------------------------------------------------------------
// B-BSP-06: Desktop <-> Hostd Config Sync Eliminates Split-Brain
// ---------------------------------------------------------------------------

describe("B-BSP-06: Desktop <-> hostd plugins.aiBrowser config sync eliminates split-brain", () => {
  test("B-BSP-06a: PluginsPane handleInstallCefRuntime, handleStartCefRuntime, and handleOpenAiBrowser sync plugins.aiBrowser = true", () => {
    const pluginsSrc = readRepoText("apps/desktop/src/views/settings/PluginsPane.tsx");
    const allDecls = collectNamedDeclMap(pluginsSrc, "PluginsPane.tsx");

    const syncDecl = extractDeclText(pluginsSrc, "PluginsPane.tsx", "syncAiBrowserState");
    assert.ok(syncDecl, "PluginsPane.tsx must define syncAiBrowserState");
    assert.match(
      syncDecl,
      /setConfig\s*\(\s*["']plugins\.aiBrowser["']/,
      "syncAiBrowserState must write plugins.aiBrowser via setConfig",
    );

    for (const handlerName of [
      "handleInstallCefRuntime",
      "handleStartCefRuntime",
      "handleOpenAiBrowser",
    ] as const) {
      const handlerBody = extractDeclText(pluginsSrc, "PluginsPane.tsx", handlerName);
      assert.ok(handlerBody, `PluginsPane.tsx must define ${handlerName}`);
      assert.equal(
        bodyEnablesAiBrowserConfig(handlerBody, allDecls),
        true,
        `B-BSP-06: PluginsPane.${handlerName} must sync/enable plugins.aiBrowser (setConfig("plugins.aiBrowser", true) or syncAiBrowserState(true)) so hostd never stays split-brain disabled`,
      );
    }
  });

  test("B-BSP-06b: AiBrowserTabPane boot and handleInstallCefInline auto-sync setConfig('plugins.aiBrowser', true) when plugins.aiBrowser is false", () => {
    const paneSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const allDecls = collectNamedDeclMap(paneSrc, "AiBrowserTabPane.tsx");

    assert.ok(
      /import\s*\{[^}]*\bsetConfig\b[^}]*\}\s*from\s*["']\.\.\/lib\/config["']/.test(paneSrc),
      "B-BSP-06: AiBrowserTabPane.tsx must import setConfig from ../lib/config",
    );
    assert.ok(
      /plugins\.aiBrowser/.test(paneSrc),
      "B-BSP-06: AiBrowserTabPane.tsx must check and sync plugins.aiBrowser",
    );
    assert.ok(
      /setConfig\s*\(\s*["']plugins\.aiBrowser["']\s*,\s*true\s*\)/.test(paneSrc),
      'B-BSP-06: AiBrowserTabPane.tsx must call setConfig("plugins.aiBrowser", true) when local CEF runs while plugins.aiBrowser is false',
    );

    const bootBody = extractDeclText(paneSrc, "AiBrowserTabPane.tsx", "boot");
    assert.ok(bootBody, "AiBrowserTabPane.tsx must define local CEF boot routine");
    assert.equal(
      bodyEnablesAiBrowserConfig(bootBody, allDecls),
      true,
      'B-BSP-06: AiBrowserTabPane boot() must auto-sync setConfig("plugins.aiBrowser", true) when local CEF starts or is running',
    );

    const installBody = extractDeclText(paneSrc, "AiBrowserTabPane.tsx", "handleInstallCefInline");
    assert.ok(installBody, "AiBrowserTabPane.tsx must define handleInstallCefInline");
    assert.equal(
      bodyEnablesAiBrowserConfig(installBody, allDecls),
      true,
      'B-BSP-06: AiBrowserTabPane handleInstallCefInline() must auto-sync setConfig("plugins.aiBrowser", true) after installing/starting CEF',
    );
  });
});
