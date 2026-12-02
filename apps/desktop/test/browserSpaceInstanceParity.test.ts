/**
 * Desktop Unit & Real React SSR Suite (`B-BSP-01`..`B-BSP-06`):
 * 1:1 Browser Instance <-> Browser Space parity, multi-place deduplication,
 * topbar +1 badge semantics, Hub live tab aggregation, false disabled banner
 * suppression, and Desktop <-> hostd config sync.
 *
 * Run standalone from `apps/desktop`:
 *   pnpm --dir apps/desktop exec node --test test/browserSpaceInstanceParity.test.ts
 * Or via the standard desktop test runner:
 *   pnpm --dir apps/desktop exec node --import ./test/_loader.mjs --test test/browserSpaceInstanceParity.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-desktop-bsp:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-desktop-bsp:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-desktop-bsp:tauri-noop", shortCircuit: true };
    }
    if (
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/") &&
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
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url === "herdr-desktop-bsp:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-desktop-bsp:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-desktop-bsp:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      path.resolve(fileURLToPath(url)) !== THIS_FILE
    ) {
      const fsPath = fileURLToPath(url);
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
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { defaultClientConfig } = await import("@herdr-pocket/protocol");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { BrowserSpacesHub, browserHubCacheStore } = await import("../src/components/BrowserSpacesHub.tsx");
const { browserSpacesStore, createUserBrowserSpace } = await import("../src/lib/browserSpaces.ts");
const { countBrowserTopbarSummary } = await import("../src/lib/browserTabBadges.ts");
const { clientConfigStore } = await import("../src/lib/config.ts");
const { localHostIdStore } = await import("../src/lib/fonts.ts");
const { resetPortalClientStateForTest } = await import("../src/lib/portalClient.ts");
const { liveStore } = await import("../src/lib/store.ts");
const {
  flushShellPersistenceNow,
  openAiBrowserTab,
  openNativeBrowserSpaceTab,
  openWebTab,
  setSelectedSpace,
  shellStore,
  tabLeaves,
  visibleTabsForSpace,
} = await import("../src/shell/shellStore.ts");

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

function readDesktopSrc(relPath: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, "src", relPath), "utf8");
}

function extractDeclText(source: string, fileName: string, name: string): string | null {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  let found: string | null = null;
  const visit = (node: ts.Node) => {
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

function collectNamedDeclMap(source: string, fileName: string): Map<string, string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const decls = new Map<string, string>();
  const visit = (node: ts.Node) => {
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

function renderHub(props?: {
  previewSpaces?: import("../src/components/BrowserSpacesHub.tsx").HubSpaceEntry[];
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

describe("B-BSP-01: openWebTab creates 1:1 BrowserSpace binding with zero orphan WebTabs", () => {
  test("openWebTab binds non-empty browserSpaceId, registers matching BrowserSpace, preserves spaceKey & void return, and reuses explicit browserSpaceId", () => {
    const wsA = "host-a\u0000workspaceA";
    const wsB = "host-a\u0000workspaceB";
    const lookup = () => undefined;

    setSelectedSpace(wsA, lookup);
    const result1 = openWebTab("https://docs.example.com", "Docs");
    assert.equal(result1, undefined, "openWebTab must preserve void return");

    const tabs1 = shellStore.get().tabs;
    assert.equal(tabs1.length, 1);
    const tab1 = tabs1[0]!;
    assert.equal(tab1.kind, "web");
    assert.equal(tab1.spaceKey, wsA, "openWebTab must preserve selected workspace spaceKey");
    assert.equal(typeof tab1.browserSpaceId, "string", "WebTab must have a non-empty browserSpaceId");
    assert.ok((tab1.browserSpaceId ?? "").trim().length > 0);

    const space1 = browserSpacesStore.get().spaces.find((sp) => sp.id === tab1.browserSpaceId);
    assert.ok(space1, "browserSpacesStore must register a matching user BrowserSpace for openWebTab");
    assert.equal(space1.kind, "user");
    assert.equal(space1.ownership, "user");
    assert.ok(
      space1.tabs.some((t) => t.url === "https://docs.example.com" && t.title === "Docs"),
      "Registered BrowserSpace must include the tab URL and title",
    );

    // Second distinct openWebTab in wsB registers a second distinct BrowserSpace and keeps workspace isolation
    const result2 = openWebTab("https://portal.example.com", "Portal", { spaceKey: wsB });
    assert.equal(result2, undefined);
    assert.equal(shellStore.get().tabs.length, 2);
    const tab2 = shellStore.get().tabs[1]!;
    assert.equal(tab2.kind, "web");
    assert.equal(tab2.spaceKey, wsB);
    assert.ok(tab2.browserSpaceId && tab2.browserSpaceId !== tab1.browserSpaceId);
    assert.equal(browserSpacesStore.get().spaces.length, 2);
    assert.deepEqual(
      visibleTabsForSpace(shellStore.get().tabs, wsA, lookup).map((t) => t.id),
      [tab1.id],
    );
    assert.deepEqual(
      visibleTabsForSpace(shellStore.get().tabs, wsB, lookup).map((t) => t.id),
      [tab2.id],
    );

    // Explicit opts.browserSpaceId referencing an existing space reuses it without duplicating spaces
    const existing = createUserBrowserSpace("已有空间", "https://existing.example.com");
    const countBeforeReuse = browserSpacesStore.get().spaces.length;
    openWebTab("https://existing.example.com/sub", "已有子页", {
      spaceKey: wsA,
      browserSpaceId: existing.id,
    });
    const tab3 = shellStore.get().tabs[2]!;
    assert.equal(tab3.kind === "web" ? tab3.browserSpaceId : "", existing.id);
    assert.equal(browserSpacesStore.get().spaces.length, countBeforeReuse);
  });
});

describe("B-BSP-02: strict 1:1 multi-place deduplication across workspaces, split panes, portals, and Hub", () => {
  test("same AI browser space across 2 workspaces + split pane + portal + hub cache counts as 1; 2nd distinct space increments 1 -> 2", () => {
    const wsA = "host-a\u0000wsA";
    const wsB = "host-a\u0000wsB";
    const wsC = "host-a\u0000wsC";
    const lookup = () => undefined;

    setSelectedSpace(wsA, lookup);
    openAiBrowserTab("host-a", "ai-1", "AI 调研", { portalId: "ptl-aib-ai-1", spaceKey: wsA });
    setSelectedSpace(wsB, lookup);
    openAiBrowserTab("host-a", "ai-1", "AI 调研", { portalId: "ptl-aib-ai-1", spaceKey: wsB });
    shellStore.set((s) => ({
      ...s,
      tabs: [
        ...s.tabs,
        {
          id: "split-host-ai",
          kind: "agent",
          agentKey: "host-a/hc:a1",
          split: {
            focusedPaneId: "pane-ai",
            root: {
              type: "split",
              id: "root-ai",
              axis: "row",
              weight: 1,
              children: [
                { type: "leaf", id: "pane-agent", weight: 1, content: { kind: "agent", agentKey: "host-a/hc:a1" } },
                {
                  type: "leaf",
                  id: "pane-ai",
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
        // Non-browser tabs must never inflate totalSpaces
        { id: "f:host-a/hc:a1:README.md", kind: "file", agentKey: "host-a/hc:a1", path: "README.md", title: "README.md" },
      ],
    }));

    // Empty cache & portals -> still 1 from openShellTabs
    assert.equal(countTopbarSummary([], {}, [], shellStore.get().tabs).totalSpaces, 1);

    // Direct leaf array input also deduplicates to 1
    const allLeaves = shellStore.get().tabs.flatMap((t) => tabLeaves(t));
    assert.equal(countTopbarSummary([], {}, [], allLeaves as unknown as Array<Record<string, unknown>>).totalSpaces, 1);

    // Overlapping portal + hub cache for the SAME host-a:ai-1 -> STILL 1
    const withOverlap = countTopbarSummary(
      [
        {
          id: "ptl-aib-ai-1",
          hostId: "host-a",
          kind: "browser",
          title: "AI 调研",
          aiBrowserSpaceId: "ai-1",
          aiBrowserOwnership: "agentWorking",
          aiBrowserPages: [{ label: "p1", title: "Home", url: "https://portal.example.com/", active: true }],
        },
      ],
      {
        "host-a": [
          {
            id: "ai-1",
            name: "AI 调研",
            kind: "ai",
            ownership: "agentWorking",
            pages: [{ label: "p1", title: "Home", url: "https://portal.example.com/", active: true }],
          },
        ],
      },
      [],
      shellStore.get().tabs,
    );
    assert.equal(withOverlap.totalSpaces, 1);
    assert.equal(withOverlap.running, 1);

    // Hub SSR with empty cache shows exactly 1 space
    const hubOne = renderHub();
    assert.match(hubOne, /class="bhub-title">1 个浏览器空间<\/h2>/);
    assert.equal((hubOne.match(/<article class="bhub-card/g) ?? []).length, 1);

    // Open a second distinct AI browser space -> increments 1 -> 2 (+1)
    openAiBrowserTab("host-a", "ai-2", "OAuth 确认", { spaceKey: wsA });
    assert.equal(countTopbarSummary([], {}, [], shellStore.get().tabs).totalSpaces, 2);
    const hubTwo = renderHub();
    assert.match(hubTwo, /class="bhub-title">2 个浏览器空间<\/h2>/);
  });

  test("same native browserSpaceId across 2 workspaces + split pane counts as 1; legacy unbound web tabs deduplicate by web:<tab.id>", () => {
    const wsA = "host-a\u0000wsA";
    const wsB = "host-a\u0000wsB";
    const wsC = "host-a\u0000wsC";
    const lookup = () => undefined;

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
          id: "split-host-web",
          kind: "agent",
          agentKey: "host-a/hc:a2",
          split: {
            focusedPaneId: "pane-web",
            root: {
              type: "split",
              id: "root-web",
              axis: "row",
              weight: 1,
              children: [
                { type: "leaf", id: "pane-agent2", weight: 1, content: { kind: "agent", agentKey: "host-a/hc:a2" } },
                {
                  type: "leaf",
                  id: "pane-web",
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

    assert.equal(countTopbarSummary([], {}, [], shellStore.get().tabs).totalSpaces, 1);
    assert.equal(
      countTopbarSummary(
        [],
        {},
        [
          {
            id: "bs-shared",
            name: "文档空间",
            kind: "user",
            ownership: "user",
            tabs: [{ id: "w-shared", title: "Docs", url: "https://docs.example.com" }],
          },
        ],
        shellStore.get().tabs,
      ).totalSpaces,
      1,
    );

    const hubOne = renderHub();
    assert.match(hubOne, /class="bhub-title">1 个浏览器空间<\/h2>/);

    // Second distinct native space -> increments 1 -> 2 (+1)
    openNativeBrowserSpaceTab("bs-second", "https://portal.example.com", "示例门户", {
      webId: "w-second",
      spaceKey: wsA,
    });
    assert.equal(countTopbarSummary([], {}, [], shellStore.get().tabs).totalSpaces, 2);

    // Legacy web tabs without browserSpaceId deduplicate by canonical web:${tab.id}
    const legacyTabs = [
      { id: "w:legacy-1", kind: "web", url: "https://a.example.com", title: "A" },
      { id: "w:legacy-1", kind: "web", url: "https://a.example.com", title: "A" },
      { id: "w:legacy-2", kind: "web", url: "https://b.example.com", title: "B" },
    ];
    assert.equal(countTopbarSummary([], {}, [], legacyTabs).totalSpaces, 2);
  });
});

describe("B-BSP-03: topbar badge +1 for every user or AI browser instance", () => {
  test("open ai-browser tab or web tab yields totalSpaces === 1 and ShellWork wires tabs + total badge count", () => {
    // 1. User opens ai-browser tab while hostd cache is empty
    openAiBrowserTab("host-a", "ai-1", "Example");
    assert.equal(countTopbarSummary([], {}, [], shellStore.get().tabs).totalSpaces, 1);

    // 2. User opens web tab -> totalSpaces === 2 (1 ai-browser + 1 web)
    openWebTab("https://docs.example.com", "Docs");
    assert.equal(
      countTopbarSummary(
        [],
        {},
        browserSpacesStore.get().spaces as unknown as ReadonlyArray<Record<string, unknown>>,
        shellStore.get().tabs,
      ).totalSpaces,
      2,
    );

    // 3. ShellWork.tsx passes `tabs` into countBrowserTopbarSummary and never renders bare `{browserRunningCount}`
    const shellSrc = readDesktopSrc("shell/ShellWork.tsx");
    const sf = ts.createSourceFile("ShellWork.tsx", shellSrc, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
    let foundArgs = 0;
    let fourthArg = "";
    let runningBadgeMarkup = "";
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "countBrowserTopbarSummary"
      ) {
        foundArgs = node.arguments.length;
        if (node.arguments[3]) {
          fourthArg = shellSrc.slice(node.arguments[3].getStart(sf), node.arguments[3].getEnd());
        }
      }
      if (ts.isConditionalExpression(node)) {
        const cond = shellSrc.slice(node.condition.getStart(sf), node.condition.getEnd());
        const whenTrue = shellSrc.slice(node.whenTrue.getStart(sf), node.whenTrue.getEnd());
        if (/\bbrowserRunningCount\s*>\s*0\b/.test(cond) && whenTrue.includes("bhub-nav-badge")) {
          runningBadgeMarkup = whenTrue;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    assert.ok(foundArgs >= 4, `ShellWork.tsx must pass open shell tabs as 4th arg to countBrowserTopbarSummary (found ${foundArgs})`);
    assert.match(fourthArg, /\btabs\b/);
    assert.ok(runningBadgeMarkup.length > 0);
    assert.doesNotMatch(
      runningBadgeMarkup,
      /\{\s*browserRunningCount\s*\}/,
      "Topbar badge must display total spaces (Math.max(totalSpaces, browserRunningCount)), not bare browserRunningCount",
    );
  });
});

describe("B-BSP-04: BrowserSpacesHub SSR never shows '0 个浏览器空间' while a browser tab is open", () => {
  test("synthesizes open ai-browser and web tabs cleanly with 1:1 dedup and zero emoji", () => {
    const wsA = "host-a\u0000workspaceA";
    const wsB = "host-a\u0000workspaceB";
    const lookup = () => undefined;

    // 1. Empty cache + empty native spaces + 1 open ai-browser tab -> '1 个浏览器空间' + title visible
    setSelectedSpace(wsA, lookup);
    openAiBrowserTab("host-a", "ai-1", "示例视频站", { spaceKey: wsA });

    const html1 = renderHub();
    assert.match(html1, /data-testid="browser-spaces-hub"/);
    assert.match(html1, /class="bhub-title">1 个浏览器空间<\/h2>/);
    assert.doesNotMatch(html1, /0 个浏览器空间/);
    assert.ok(html1.includes("示例视频站"));
    assert.equal(/\p{Extended_Pictographic}/u.test(html1), false);

    // 2. Same host-a:ai-1 opened in 2 workspaces -> still '1 个浏览器空间'
    setSelectedSpace(wsB, lookup);
    openAiBrowserTab("host-a", "ai-1", "示例视频站", { spaceKey: wsB });
    const htmlDedup = renderHub();
    assert.match(htmlDedup, /class="bhub-title">1 个浏览器空间<\/h2>/);
    assert.equal((htmlDedup.match(/<article class="bhub-card/g) ?? []).length, 1);

    // 3. 1 ai-browser tab + 1 web tab (even if browserSpacesStore was empty) -> '2 个浏览器空间'
    shellStore.set((s) => ({
      ...s,
      tabs: [
        ...s.tabs,
        {
          id: "w:direct-doc",
          kind: "web",
          url: "https://docs.example.com",
          title: "离线文档",
          spaceKey: wsA,
        },
      ],
    }));
    const html2 = renderHub();
    assert.match(html2, /class="bhub-title">2 个浏览器空间<\/h2>/);
    assert.ok(html2.includes("示例视频站"));
    assert.ok(html2.includes("离线文档"));
    assert.equal((html2.match(/<article class="bhub-card/g) ?? []).length, 2);

    // 4. When hostd cache ALSO carries host-a:ai-1, Hub deduplicates cache + open tab -> still '2 个浏览器空间'
    browserHubCacheStore.set({
      spacesByHost: {
        "host-a": [
          {
            id: "ai-1",
            name: "示例视频站",
            kind: "ai",
            ownership: "user",
            pages: [{ label: "p1", title: "示例视频站", url: "https://video.example.com/", active: true }],
          },
        ],
      },
      enabledByHost: { "host-a": true },
      updatedAt: 500,
    });
    const html2WithCache = renderHub();
    assert.match(html2WithCache, /class="bhub-title">2 个浏览器空间<\/h2>/);
    assert.equal((html2WithCache.match(/<article class="bhub-card/g) ?? []).length, 2);
  });
});

describe("B-BSP-05: BrowserSpacesHub SSR suppresses false '尚未开启 AI 浏览器引擎' banner for active local host", () => {
  test("hides banner when local host has open ai-browser tab or plugins.aiBrowser=true while preserving remote disabled hosts and override prop", () => {
    // 1. Open local ai-browser tab suppresses stale enabledByHost["host-a"] === false
    localHostIdStore.set("host-a");
    browserHubCacheStore.set({
      spacesByHost: {},
      enabledByHost: { "host-a": false },
      updatedAt: 10,
    });
    openAiBrowserTab("host-a", "ai-1", "示例视频站");

    const htmlOpenTab = renderHub();
    assert.match(htmlOpenTab, /data-testid="browser-spaces-hub"/);
    assert.doesNotMatch(htmlOpenTab, /尚未开启 AI 浏览器引擎/);

    // 2. Local plugins.aiBrowser === true suppresses stale enabledByHost["host-a"] === false,
    //    while remote host-b ('buildbox') with enabledByHost["host-b"] === false STILL displays the banner!
    resetStores();
    localHostIdStore.set("host-a");
    setClientAiBrowserConfig(true);
    browserHubCacheStore.set({
      spacesByHost: {},
      enabledByHost: { "host-a": false, "host-b": false },
      updatedAt: 20,
    });

    const htmlMixed = renderHub();
    assert.match(htmlMixed, /data-testid="browser-spaces-hub"/);
    assert.match(htmlMixed, /buildbox\s+尚未开启 AI 浏览器引擎/);
    assert.doesNotMatch(htmlMixed, /workstation[^<]*尚未开启 AI 浏览器引擎/);

    // 3. Explicit disabledHostNames override prop still works for unit tests & SSR snapshots
    const htmlOverride = renderHub({ previewSpaces: [], disabledHostNames: ["workstation"] });
    assert.match(htmlOverride, /workstation\s+尚未开启 AI 浏览器引擎/);
  });
});

describe("B-BSP-06: PluginsPane & AiBrowserTabPane auto-sync plugins.aiBrowser = true", () => {
  test("PluginsPane CEF/open handlers and AiBrowserTabPane boot/install handlers sync plugins.aiBrowser", () => {
    const pluginsSrc = readDesktopSrc("views/settings/PluginsPane.tsx");
    const pluginDecls = collectNamedDeclMap(pluginsSrc, "PluginsPane.tsx");
    for (const fnName of ["handleInstallCefRuntime", "handleStartCefRuntime", "handleOpenAiBrowser"] as const) {
      const body = extractDeclText(pluginsSrc, "PluginsPane.tsx", fnName);
      assert.ok(body, `PluginsPane.tsx must define ${fnName}`);
      assert.equal(
        bodyEnablesAiBrowserConfig(body, pluginDecls),
        true,
        `PluginsPane.${fnName} must sync plugins.aiBrowser = true`,
      );
    }

    const paneSrc = readDesktopSrc("components/AiBrowserTabPane.tsx");
    const paneDecls = collectNamedDeclMap(paneSrc, "AiBrowserTabPane.tsx");
    assert.ok(
      /setConfig\s*\(\s*["']plugins\.aiBrowser["']\s*,\s*true\s*\)/.test(paneSrc),
      'AiBrowserTabPane.tsx must auto-sync setConfig("plugins.aiBrowser", true)',
    );
    const bootBody = extractDeclText(paneSrc, "AiBrowserTabPane.tsx", "boot");
    assert.ok(bootBody, "AiBrowserTabPane.tsx must define boot");
    assert.equal(
      bodyEnablesAiBrowserConfig(bootBody, paneDecls),
      true,
      'AiBrowserTabPane boot must auto-sync setConfig("plugins.aiBrowser", true) when CEF starts/is running',
    );
    const inlineInstallBody = extractDeclText(paneSrc, "AiBrowserTabPane.tsx", "handleInstallCefInline");
    assert.ok(inlineInstallBody, "AiBrowserTabPane.tsx must define handleInstallCefInline");
    assert.equal(
      bodyEnablesAiBrowserConfig(inlineInstallBody, paneDecls),
      true,
      'AiBrowserTabPane handleInstallCefInline must auto-sync setConfig("plugins.aiBrowser", true)',
    );
  });
});
