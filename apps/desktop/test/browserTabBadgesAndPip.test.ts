/**
 * Failing-First Unit & Contract Suite: Browser Tab Index Badges (1..6),
 * Topbar Summary Deduplication, Mod+Alt+1..9 Subtab Shortcuts, and
 * Workspace-Level Floating AI Browser PiP Selector.
 *
 * Run from apps/desktop:
 *   pnpm --dir apps/desktop exec node --import ./test/_loader.mjs --test test/browserTabBadgesAndPip.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import * as browserUx from "../src/lib/browserUx.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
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

const { overlayStore } = await import("../src/components/PocketUI.tsx");

interface BrowserTabBadgeItem {
  index: number;
  label: string;
  title: string;
  url: string;
  active: boolean;
}

interface BrowserTabBadgesModule {
  buildBrowserTabBadgeItems: (
    pages: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>,
    maxVisible?: number,
  ) => {
    visible: BrowserTabBadgeItem[];
    overflowCount: number;
    activeIndex: number;
    total: number;
  };
  countBrowserTopbarSummary: (
    portalItems: ReadonlyArray<Record<string, unknown>>,
    hubSpacesByHost: Record<string, ReadonlyArray<Record<string, unknown>>>,
    nativeSpaces: ReadonlyArray<Record<string, unknown>>,
  ) => {
    totalSpaces: number;
    totalPages: number;
    running: number;
    handoff: number;
  };
}

interface AiBrowserPipModule {
  selectFloatingAiBrowserItems: (input: {
    portalItems: ReadonlyArray<Record<string, unknown>>;
    activeTab?: Record<string, unknown> | null;
    visibleLeaves?: ReadonlyArray<Record<string, unknown>>;
    dismissedById?: Record<string, number>;
    openSeqById?: Record<string, number>;
    pinnedIds?: ReadonlySet<string>;
    overlaysOpen?: number;
    modalOpen?: boolean;
    nativeSurfaceOccluded?: boolean;
  }) => {
    items: Array<Record<string, unknown>>;
    occludedByNative: boolean;
  };
}

async function requireBrowserTabBadgesModule(): Promise<BrowserTabBadgesModule> {
  const fullPath = path.resolve(DESKTOP_ROOT, "src/lib/browserTabBadges.ts");
  assert.ok(
    existsSync(fullPath),
    "Missing apps/desktop/src/lib/browserTabBadges.ts (must export buildBrowserTabBadgeItems and countBrowserTopbarSummary)",
  );
  const mod = (await import(pathToFileURL(fullPath).href)) as Partial<BrowserTabBadgesModule>;
  assert.equal(
    typeof mod.buildBrowserTabBadgeItems,
    "function",
    "apps/desktop/src/lib/browserTabBadges.ts must export buildBrowserTabBadgeItems()",
  );
  assert.equal(
    typeof mod.countBrowserTopbarSummary,
    "function",
    "apps/desktop/src/lib/browserTabBadges.ts must export countBrowserTopbarSummary()",
  );
  return mod as BrowserTabBadgesModule;
}

async function requireAiBrowserPipModule(): Promise<AiBrowserPipModule> {
  const fullPath = path.resolve(DESKTOP_ROOT, "src/lib/aiBrowserPip.ts");
  assert.ok(
    existsSync(fullPath),
    "Missing apps/desktop/src/lib/aiBrowserPip.ts (must export selectFloatingAiBrowserItems)",
  );
  const mod = (await import(pathToFileURL(fullPath).href)) as Partial<AiBrowserPipModule>;
  assert.equal(
    typeof mod.selectFloatingAiBrowserItems,
    "function",
    "apps/desktop/src/lib/aiBrowserPip.ts must export selectFloatingAiBrowserItems()",
  );
  return mod as AiBrowserPipModule;
}

function makePages(count: number, activeOneBased = 1) {
  return Array.from({ length: count }, (_, idx) => ({
    label: `p${idx + 1}`,
    title: `Page ${idx + 1}`,
    url: `https://docs.example.com/page-${idx + 1}`,
    active: idx + 1 === activeOneBased,
  }));
}

describe("browserTabBadges: buildBrowserTabBadgeItems & countBrowserTopbarSummary", () => {
  test("buildBrowserTabBadgeItems handles 0, 1, 6, and 9 pages with exact 1..6 indices, overflowCount, and activeIndex", async () => {
    const { buildBrowserTabBadgeItems } = await requireBrowserTabBadgesModule();

    // 0 pages
    const empty = buildBrowserTabBadgeItems([]);
    assert.deepEqual(empty, { visible: [], overflowCount: 0, activeIndex: 0, total: 0 });

    // 1 page (must still produce index 1 for single-tab indicator)
    const single = buildBrowserTabBadgeItems([
      { label: "p1", title: "Docs Home", url: "https://docs.example.com/", active: true },
    ]);
    assert.equal(single.total, 1);
    assert.equal(single.overflowCount, 0);
    assert.equal(single.activeIndex, 1);
    assert.deepEqual(single.visible, [
      {
        index: 1,
        label: "p1",
        title: "Docs Home",
        url: "https://docs.example.com/",
        active: true,
      },
    ]);

    // 6 pages (exact default cap, zero overflow)
    const six = buildBrowserTabBadgeItems(makePages(6, 3));
    assert.equal(six.total, 6);
    assert.equal(six.overflowCount, 0);
    assert.equal(six.activeIndex, 3);
    assert.deepEqual(
      six.visible.map((p) => p.index),
      [1, 2, 3, 4, 5, 6],
    );
    assert.equal(six.visible[2]?.active, true);
    assert.equal(six.visible[0]?.active, false);

    // 9 pages -> visible 1..6 + +3 overflow
    const nineActive2 = buildBrowserTabBadgeItems(makePages(9, 2));
    assert.equal(nineActive2.total, 9);
    assert.equal(nineActive2.overflowCount, 3);
    assert.equal(nineActive2.activeIndex, 2);
    assert.deepEqual(
      nineActive2.visible.map((p) => p.index),
      [1, 2, 3, 4, 5, 6],
    );

    // 9 pages with active page beyond cap (page 8)
    const nineActive8 = buildBrowserTabBadgeItems(makePages(9, 8));
    assert.equal(nineActive8.total, 9);
    assert.equal(nineActive8.overflowCount, 3);
    assert.equal(nineActive8.activeIndex, 8);
    assert.equal(nineActive8.visible.length, 6);

    // Normalization of omitted optional fields + custom/invalid maxVisible boundaries
    const normalized = buildBrowserTabBadgeItems([{}, { title: "Second" }]);
    assert.equal(normalized.total, 2);
    assert.equal(normalized.activeIndex, 1);
    assert.equal(normalized.visible[0]?.index, 1);
    assert.equal(normalized.visible[0]?.label, "p1");
    assert.equal(normalized.visible[0]?.title, "");
    assert.equal(normalized.visible[0]?.url, "");

    const customCap = buildBrowserTabBadgeItems(makePages(7, 1), 4);
    assert.equal(customCap.visible.length, 4);
    assert.equal(customCap.overflowCount, 3);

    const nanCap = buildBrowserTabBadgeItems(makePages(7, 1), Number.NaN);
    assert.equal(nanCap.visible.length, 6);
    assert.equal(nanCap.overflowCount, 1);
  });

  test("countBrowserTopbarSummary counts user-only spaces and deduplicates portals, hub cache, and native spaces", async () => {
    const { countBrowserTopbarSummary } = await requireBrowserTabBadgesModule();

    // Empty state
    assert.deepEqual(countBrowserTopbarSummary([], {}, []), {
      totalSpaces: 0,
      totalPages: 0,
      running: 0,
      handoff: 0,
    });

    // User-only spaces (zero AI running) still surface totalSpaces & totalPages for neutral topbar badge
    const userOnly = countBrowserTopbarSummary(
      [
        {
          id: "ptl-win-ignored",
          hostId: "host-a",
          kind: "window",
          title: "Not a browser space",
          canInteract: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        "host-a": [
          {
            id: "usr-1",
            name: "Research",
            kind: "user",
            ownership: "user",
            pages: makePages(3, 1),
          },
        ],
      },
      [
        {
          id: "default",
          name: "Default",
          kind: "user",
          ownership: "user",
          activeTabId: "t1",
          tabs: [
            { id: "t1", title: "Home", url: "https://portal.example.com/" },
            { id: "t2", title: "Docs", url: "https://docs.example.com/" },
          ],
        },
      ],
    );
    assert.deepEqual(userOnly, {
      totalSpaces: 2,
      totalPages: 5,
      running: 0,
      handoff: 0,
    });

    // Full deduplication across live portals + hub cache + native spaces:
    // - host-a:ai-2 appears in BOTH portalItems and hubSpacesByHost (handoff, 2 pages) -> counted once
    // - host-a:ai-3 is stale agentHandoff in hub cache, resolved to "user" in live portal (2 pages) -> live wins
    // - host-b:ai-1 is agentWorking in live portal (3 pages)
    // - native:default is user space (2 tabs)
    const deduped = countBrowserTopbarSummary(
      [
        {
          id: "ptl-aib-ai-2",
          hostId: "host-a",
          kind: "browser",
          title: "OAuth Handoff",
          aiBrowserSpaceId: "ai-2",
          aiBrowserOwnership: "agentHandoff",
          aiBrowserPages: makePages(2, 1),
        },
        {
          id: "ptl-aib-ai-3",
          hostId: "host-a",
          kind: "browser",
          title: "Resolved Space",
          aiBrowserSpaceId: "ai-3",
          aiBrowserOwnership: "user",
          aiBrowserPages: makePages(2, 2),
        },
        {
          id: "ptl-aib-ai-1",
          hostId: "host-b",
          kind: "browser",
          title: "Remote Working",
          aiBrowserSpaceId: "ai-1",
          aiBrowserOwnership: "agentWorking",
          aiBrowserPages: makePages(3, 2),
        },
      ],
      {
        "host-a": [
          {
            id: "ai-2",
            name: "OAuth Handoff",
            kind: "ai",
            ownership: "agentHandoff",
            pages: makePages(2, 1),
          },
          {
            id: "ai-3",
            name: "Resolved Space",
            kind: "ai",
            ownership: "agentHandoff",
            pages: makePages(2, 1),
          },
        ],
      },
      [
        {
          id: "default",
          name: "Default",
          kind: "user",
          ownership: "user",
          activeTabId: "panel-web",
          tabs: [
            { id: "panel-web", title: "Start", url: "https://portal.example.com/" },
            { id: "t-2", title: "Guide", url: "https://docs.example.com/" },
          ],
        },
      ],
    );
    assert.deepEqual(deduped, {
      totalSpaces: 4,
      totalPages: 9,
      running: 2,
      handoff: 1,
    });
  });
});

describe("browserUx: matchBrowserShortcut Mod+Alt+Digit1..Digit9 subtab jump", () => {
  test("maps Mod+Alt+Digit1..Digit9 across darwin/win32/linux using event.code without colliding with Mod+1..9", () => {
    const macOptionKeys = ["\u00a1", "\u2122", "\u00a3", "\u00a2", "\u221e", "\u00a7", "\u00b6", "\u2022", "\u00aa"];

    for (let n = 1; n <= 9; n += 1) {
      const code = `Digit${n}`;
      // macOS: Cmd+Option+DigitN even when e.key is an Option dead/symbol character
      assert.equal(
        browserUx.matchBrowserShortcut(
          { key: macOptionKeys[n - 1]!, code, metaKey: true, altKey: true },
          "darwin",
        ),
        `browser.selectSubTab:${n}`,
        `darwin Cmd+Option+${code} must map to browser.selectSubTab:${n}`,
      );
      // Windows & Linux: Ctrl+Alt+DigitN
      assert.equal(
        browserUx.matchBrowserShortcut(
          { key: String(n), code, ctrlKey: true, altKey: true },
          "win32",
        ),
        `browser.selectSubTab:${n}`,
        `win32 Ctrl+Alt+${code} must map to browser.selectSubTab:${n}`,
      );
      assert.equal(
        browserUx.matchBrowserShortcut(
          { key: String(n), code, ctrlKey: true, altKey: true },
          "linux",
        ),
        `browser.selectSubTab:${n}`,
        `linux Ctrl+Alt+${code} must map to browser.selectSubTab:${n}`,
      );
      // Zero collision with workspace tab switch Mod+1..9 (without Alt)
      assert.equal(
        browserUx.matchBrowserShortcut({ key: String(n), code, metaKey: true }, "darwin"),
        null,
        `darwin Cmd+${n} must not be hijacked by browser subtab matcher`,
      );
      assert.equal(
        browserUx.matchBrowserShortcut({ key: String(n), code, ctrlKey: true }, "win32"),
        null,
        `win32 Ctrl+${n} must not be hijacked by browser subtab matcher`,
      );
      assert.equal(
        browserUx.matchBrowserShortcut({ key: String(n), code, ctrlKey: true }, "linux"),
        null,
        `linux Ctrl+${n} must not be hijacked by browser subtab matcher`,
      );
    }

    // Ignored inside editable inputs on all platforms
    assert.equal(
      browserUx.matchBrowserShortcut(
        { key: "\u00a1", code: "Digit1", metaKey: true, altKey: true, isEditableTarget: true },
        "darwin",
      ),
      null,
    );
    assert.equal(
      browserUx.matchBrowserShortcut(
        { key: "2", code: "Digit2", ctrlKey: true, altKey: true, isEditableTarget: true },
        "win32",
      ),
      null,
    );

    // Non-1..9 / wrong modifier / Shift held must return null
    assert.equal(
      browserUx.matchBrowserShortcut({ key: "0", code: "Digit0", metaKey: true, altKey: true }, "darwin"),
      null,
    );
    assert.equal(
      browserUx.matchBrowserShortcut({ key: "1", code: "Digit1", ctrlKey: true, altKey: true }, "darwin"),
      null,
    );
    assert.equal(
      browserUx.matchBrowserShortcut({ key: "1", code: "Digit1", metaKey: true, altKey: true }, "win32"),
      null,
    );
    assert.equal(
      browserUx.matchBrowserShortcut(
        { key: "1", code: "Digit1", metaKey: true, altKey: true, shiftKey: true },
        "darwin",
      ),
      null,
    );

    // Existing browser shortcuts remain intact
    assert.equal(browserUx.matchBrowserShortcut({ key: "l", metaKey: true }, "darwin"), "browser.focusAddressBar");
    assert.equal(browserUx.matchBrowserShortcut({ key: "f", ctrlKey: true }, "win32"), "browser.find");
  });
});

describe("aiBrowserPip: selectFloatingAiBrowserItems visibility, occlusion, and dismiss semantics", () => {
  test("surfaces CLI unattributed ai-2 and cross-agent spaces, excludes active leaf/overlays, yields on native surface without overlayStore, and re-surfaces on handoff/openSeq", async () => {
    const { selectFloatingAiBrowserItems } = await requireAiBrowserPipModule();

    const cliAi2 = {
      id: "ptl-aib-ai-2",
      hostId: "host-a",
      agentKey: undefined,
      kind: "browser",
      title: "CLI Research",
      url: "https://docs.example.com/cli",
      canInteract: true,
      aiBrowserSpaceId: "ai-2",
      aiBrowserOwnership: "agentWorking",
      aiBrowserPages: makePages(6, 2),
      createdAt: 1000,
      updatedAt: 2000,
    };
    const crossAgentHandoff = {
      id: "ptl-aib-ai-9",
      hostId: "host-b",
      agentKey: "host-b/hc:other-worker",
      kind: "browser",
      title: "OAuth Check",
      url: "https://accounts.example.com/login",
      canInteract: true,
      aiBrowserSpaceId: "ai-9",
      aiBrowserOwnership: "agentHandoff",
      aiBrowserPages: makePages(2, 1),
      createdAt: 1100,
      updatedAt: 2100,
    };
    const userOwnedSpace = {
      id: "ptl-aib-usr-1",
      hostId: "host-a",
      agentKey: "host-a/hc:t1",
      kind: "browser",
      title: "User Reading",
      url: "https://portal.example.com/",
      canInteract: true,
      aiBrowserSpaceId: "usr-1",
      aiBrowserOwnership: "user",
      aiBrowserPages: makePages(1, 1),
      createdAt: 900,
      updatedAt: 1900,
    };
    const nonBrowserPortal = {
      id: "ptl-win-7",
      hostId: "host-a",
      agentKey: "host-a/hc:t1",
      kind: "window",
      title: "Preview Window",
      canInteract: true,
      createdAt: 1200,
      updatedAt: 2200,
    };

    const allPortals = [cliAi2, crossAgentHandoff, userOwnedSpace, nonBrowserPortal];

    // 1) Surfaces unattributed CLI ai-2 AND cross-agent ai-9 regardless of active agent tab; ignores user-owned & non-browser portals
    const activeAgentTab = { id: "tab-agent-1", kind: "agent", agentKey: "host-a/hc:t1" };
    const base = selectFloatingAiBrowserItems({
      portalItems: allPortals,
      activeTab: activeAgentTab,
      visibleLeaves: [{ id: "leaf-1", content: { kind: "agent", agentKey: "host-a/hc:t1" } }],
      overlaysOpen: 0,
      modalOpen: false,
      nativeSurfaceOccluded: false,
    });
    assert.equal(base.occludedByNative, false);
    const baseIds = base.items.map((x) => x.id);
    assert.ok(baseIds.includes("ptl-aib-ai-2"), "CLI unattributed ai-2 space must surface in floating PiP");
    assert.ok(baseIds.includes("ptl-aib-ai-9"), "Cross-agent handoff space must surface in floating PiP");
    assert.ok(!baseIds.includes("ptl-aib-usr-1"), "Unpinned user-owned browser space must not auto-surface");
    assert.ok(!baseIds.includes("ptl-win-7"), "Non-AI-browser window portal must not surface in AiBrowserFloatingPiP");

    // 2) Explicitly pinned user-owned AI browser space DOES surface
    const withPinned = selectFloatingAiBrowserItems({
      portalItems: allPortals,
      activeTab: activeAgentTab,
      visibleLeaves: [],
      pinnedIds: new Set(["ptl-aib-usr-1"]),
    });
    assert.ok(withPinned.items.some((x) => x.id === "ptl-aib-usr-1"));

    // 3) Space already visible in an active ai-browser leaf is excluded (zero duplicate stage)
    const leafExcluded = selectFloatingAiBrowserItems({
      portalItems: allPortals,
      activeTab: { id: "aib:host-a:ai-2", kind: "ai-browser", hostId: "host-a", spaceId: "ai-2" },
      visibleLeaves: [
        { id: "leaf-aib", content: { kind: "ai-browser", hostId: "host-a", spaceId: "ai-2" } },
      ],
    });
    assert.equal(
      leafExcluded.items.some((x) => x.id === "ptl-aib-ai-2"),
      false,
      "Space already visible in active ai-browser leaf must be excluded from floating PiP",
    );
    assert.equal(
      leafExcluded.items.some((x) => x.id === "ptl-aib-ai-9"),
      true,
      "Other host/space AI portal must remain visible",
    );

    // 4) Hides cleanly when overlays or modals are open
    assert.deepEqual(
      selectFloatingAiBrowserItems({ portalItems: allPortals, overlaysOpen: 1 }),
      { items: [], occludedByNative: false },
    );
    assert.deepEqual(
      selectFloatingAiBrowserItems({ portalItems: allPortals, modalOpen: true }),
      { items: [], occludedByNative: false },
    );

    // 5) Yields on native WKWebView/CEF NSView occlusion WITHOUT touching overlayStore
    overlayStore.set({ open: 0 });
    const occluded = selectFloatingAiBrowserItems({
      portalItems: allPortals,
      activeTab: { id: "web-1", kind: "web", url: "https://portal.example.com/" },
      nativeSurfaceOccluded: true,
    });
    assert.deepEqual(occluded, { items: [], occludedByNative: true });
    assert.equal(overlayStore.get().open, 0, "Yielding on native surface must NEVER mutate overlayStore");

    const pipLibSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/lib/aiBrowserPip.ts"), "utf8");
    assert.doesNotMatch(
      pipLibSrc,
      /\boverlayStore\b/,
      "aiBrowserPip.ts must remain pure and never import or mutate overlayStore",
    );

    // 6) Dismissed working space stays hidden until agentHandoff transition OR higher openSeq
    const dismissedWorking = selectFloatingAiBrowserItems({
      portalItems: [cliAi2],
      dismissedById: { "ptl-aib-ai-2": 2 },
      openSeqById: { "ptl-aib-ai-2": 2 },
    });
    assert.deepEqual(dismissedWorking.items, [], "Dismissed agentWorking space at current seq must stay hidden");

    const resurfacedOnHandoff = selectFloatingAiBrowserItems({
      portalItems: [{ ...cliAi2, aiBrowserOwnership: "agentHandoff" }],
      dismissedById: { "ptl-aib-ai-2": 2 },
      openSeqById: { "ptl-aib-ai-2": 2 },
    });
    assert.deepEqual(
      resurfacedOnHandoff.items.map((x) => x.id),
      ["ptl-aib-ai-2"],
      "Dismissed space MUST re-surface when ownership transitions to agentHandoff",
    );

    const resurfacedOnNewOpenSeq = selectFloatingAiBrowserItems({
      portalItems: [cliAi2],
      dismissedById: { "ptl-aib-ai-2": 2 },
      openSeqById: { "ptl-aib-ai-2": 3 },
    });
    assert.deepEqual(
      resurfacedOnNewOpenSeq.items.map((x) => x.id),
      ["ptl-aib-ai-2"],
      "Dismissed space MUST re-surface when openSeq increases above dismissed sequence",
    );
  });
});
