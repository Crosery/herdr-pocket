import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("browserSpacesHub.test.ts")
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { liveStore } = await import("../src/lib/store.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { BrowserSpacesHub, browserHubCacheStore, countBrowserHandoffSpaces } = await import(
  "../src/components/BrowserSpacesHub.tsx"
);
const {
  closeBrowserHub,
  moveTabToSpace,
  openAiBrowserTab,
  openBrowserHub,
  setSelectedSpace,
  shellStore,
  tabLeaves,
  toggleBrowserHub,
  visibleTabsForSpace,
} = await import("../src/shell/shellStore.ts");

function resetStores(): void {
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
  browserHubCacheStore.set({
    spacesByHost: {},
    enabledByHost: {},
    updatedAt: 0,
  });
}

afterEach(() => {
  resetStores();
});

test("toggleBrowserHub / openBrowserHub / closeBrowserHub manage global Hub overlay state", () => {
  assert.equal(shellStore.get().browserHubOpen, false);

  openBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);

  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, false);

  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);

  closeBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, false);
});

test("openAiBrowserTab creates independent per-workspace tab instances without stealing from other workspaces", () => {
  const wsA = "host-a\u0000workspaceA";
  const wsB = "host-a\u0000workspaceB";
  const lookup = () => undefined;

  // Open space ai-1 in Workspace A
  setSelectedSpace(wsA, lookup);
  openAiBrowserTab("host-a", "ai-1", "AI 调研", { portalId: "ptl-aib-ai-1", spaceKey: wsA });
  assert.equal(shellStore.get().tabs.length, 1);
  const tabA = shellStore.get().tabs[0]!;
  assert.equal(tabA.id, `aib:host-a:ai-1@${wsA}`);
  assert.equal(tabA.kind === "ai-browser" ? tabA.spaceKey : null, wsA);
  assert.equal(shellStore.get().active, tabA.id);

  // Switch to Workspace B and open the SAME browser space ai-1 -> creates a new tab in Workspace B
  setSelectedSpace(wsB, lookup);
  openAiBrowserTab("host-a", "ai-1", "AI 调研", { portalId: "ptl-aib-ai-1", spaceKey: wsB });
  assert.equal(shellStore.get().tabs.length, 2);
  const tabB = shellStore.get().tabs[1]!;
  assert.equal(tabB.id, `aib:host-a:ai-1@${wsB}`);
  assert.equal(tabB.kind === "ai-browser" ? tabB.spaceKey : null, wsB);
  assert.equal(shellStore.get().active, tabB.id);

  // Workspace A still owns its original tab untouched
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsA, lookup).map((t) => t.id),
    [tabA.id],
  );
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsB, lookup).map((t) => t.id),
    [tabB.id],
  );

  // Re-opening ai-1 while still in Workspace B focuses tabB instead of duplicating
  openAiBrowserTab("host-a", "ai-1", "AI 调研（更新）", { portalId: "ptl-aib-ai-1", spaceKey: wsB });
  assert.equal(shellStore.get().tabs.length, 2);
  assert.equal(shellStore.get().active, tabB.id);
  const updatedTabB = shellStore.get().tabs.find((t) => t.id === tabB.id);
  assert.equal(updatedTabB?.kind === "ai-browser" ? updatedTabB.title : "", "AI 调研（更新）");

  // splitBesideActive splits a browser space beside the active pane in the current workspace
  openAiBrowserTab("host-a", "ai-2", "OAuth 验证", {
    portalId: "ptl-aib-ai-2",
    spaceKey: wsB,
    splitBesideActive: true,
  });
  assert.equal(shellStore.get().tabs.length, 2);
  const splitTabB = shellStore.get().tabs.find((t) => t.id === tabB.id)!;
  const leaves = tabLeaves(splitTabB);
  assert.equal(leaves.length, 2);
  assert.equal(leaves.some((l) => l.content.kind === "ai-browser" && l.content.spaceId === "ai-2"), true);
});

test("moveTabToSpace moves ai-browser tabs between workspaces and supports global pinning across all hosts", () => {
  const wsA = "host-a\u0000workspaceA";
  const wsB = "host-a\u0000workspaceB";
  const wsOtherHost = "host-b\u0000release";
  const lookup = () => undefined;

  setSelectedSpace(wsA, lookup);
  openAiBrowserTab("host-a", "usr-1", "文档空间", { spaceKey: wsA });
  const tabId = shellStore.get().tabs[0]!.id;

  // Attach synthetic doc fields to verify moveTabToSpace clears them cleanly
  shellStore.set((s) => ({
    ...s,
    tabs: s.tabs.map((t) =>
      t.id === tabId ? { ...t, docHostId: "host-a", docSpaceId: "sp-a", docSpaceName: "workspaceA" } : t,
    ),
  }));

  // Move Workspace A -> Workspace B
  moveTabToSpace(tabId, wsB);
  const moved = shellStore.get().tabs.find((t) => t.id === tabId)!;
  assert.equal(moved.kind === "ai-browser" ? moved.spaceKey : undefined, wsB);
  assert.equal(moved.docHostId, undefined);
  assert.equal(moved.docSpaceId, undefined);
  assert.equal(moved.docSpaceName, undefined);
  assert.equal(visibleTabsForSpace(shellStore.get().tabs, wsA, lookup).length, 0);
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsB, lookup).map((t) => t.id),
    [tabId],
  );
  assert.equal(shellStore.get().activeBySpace[wsB], tabId);

  // Pin globally (null) -> sets globalPinned: true and stays visible across ALL spaces, including another host!
  moveTabToSpace(tabId, null);
  const pinned = shellStore.get().tabs.find((t) => t.id === tabId)!;
  assert.equal(pinned.kind === "ai-browser" ? pinned.spaceKey : "wrong", null);
  assert.equal(pinned.kind === "ai-browser" ? pinned.globalPinned : false, true);
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsA, lookup).map((t) => t.id),
    [tabId],
  );
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsB, lookup).map((t) => t.id),
    [tabId],
  );
  assert.deepEqual(
    visibleTabsForSpace(shellStore.get().tabs, wsOtherHost, lookup).map((t) => t.id),
    [tabId],
  );

  // Focusing the globally pinned tab in wsOtherHost keeps it globally pinned (spaceKey stays null, globalPinned stays true)
  setSelectedSpace(wsOtherHost, lookup);
  openAiBrowserTab("host-a", "usr-1", "文档空间", { spaceKey: wsOtherHost });
  assert.equal(shellStore.get().tabs.length, 1);
  const stillPinned = shellStore.get().tabs[0]!;
  assert.equal(stillPinned.kind === "ai-browser" ? stillPinned.spaceKey : "wrong", null);
  assert.equal(stillPinned.kind === "ai-browser" ? stillPinned.globalPinned : false, true);

  // Moving a globally pinned tab back to a specific space clears globalPinned
  moveTabToSpace(tabId, wsB);
  const unpinned = shellStore.get().tabs.find((t) => t.id === tabId)!;
  assert.equal(unpinned.kind === "ai-browser" ? unpinned.spaceKey : undefined, wsB);
  assert.equal(unpinned.kind === "ai-browser" ? unpinned.globalPinned : true, false);
  assert.equal(visibleTabsForSpace(shellStore.get().tabs, wsOtherHost, lookup).length, 0);

  // Legacy upgrade safety: v0.2.61 tab with `!spaceKey && !globalPinned` stays scoped to its own hostId
  shellStore.set({
    tabs: [
      {
        id: "aib:host-a:legacy-1",
        kind: "ai-browser",
        hostId: "host-a",
        spaceId: "legacy-1",
        title: "Legacy Tab",
      },
    ],
  });
  assert.equal(visibleTabsForSpace(shellStore.get().tabs, wsA, lookup).length, 1);
  assert.equal(visibleTabsForSpace(shellStore.get().tabs, wsB, lookup).length, 1);
  assert.equal(
    visibleTabsForSpace(shellStore.get().tabs, wsOtherHost, lookup).length,
    0,
    "Legacy unscoped ai-browser tab without globalPinned must not flood another host's spaces",
  );
});

test("BrowserSpacesHub renders Space cards, 需要你处理 badge, Profile labels, and + New Space card with zero emoji", () => {
  const sampleSpaces = [
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      space: {
        id: "ai-2",
        name: "OAuth 授权确认",
        kind: "ai" as const,
        ownership: "agentHandoff" as const,
        handoffReason: "需要你完成扫码验证",
        profileId: "default",
        profileLabel: "Pocket 持久",
        pages: [{ label: "p1", title: "OAuth Login", url: "https://accounts.example.com/oauth", active: true }],
      },
    },
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      space: {
        id: "ai-1",
        name: "AI 调研空间",
        kind: "ai" as const,
        ownership: "agentWorking" as const,
        profileId: "default",
        profileLabel: "Pocket 持久",
        pages: [
          { label: "p1", title: "Home", url: "https://example.com/", active: false },
          { label: "p2", title: "Search", url: "https://example.com/search", active: true },
        ],
      },
    },
    {
      hostId: "host-b",
      hostName: "buildbox",
      isLocalHost: false,
      space: {
        id: "iso-1",
        name: "无痕回归测试",
        kind: "user" as const,
        ownership: "user" as const,
        profileId: "ephemeral-iso-1",
        profileLabel: "临时隔离",
        pages: [{ label: "p1", title: "Staging", url: "https://staging.example.com", active: true }],
      },
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(BrowserSpacesHub, { previewSpaces: sampleSpaces }),
    ),
  );

  assert.match(html, /class="bhub-title">浏览器空间<\/h2>/);
  assert.match(html, /class="bhub-count-pill mono"[^>]*>3<\/span>/);
  assert.match(html, /需要你处理/);
  assert.match(html, /AI 运行中/);
  assert.match(html, /OAuth 授权确认/);
  assert.equal(/Pocket 持久/.test(html), false, "Default persistent profile noise must stay hidden on Hub cards");
  assert.match(html, /临时隔离/);
  assert.match(html, /2 页/);
  assert.match(html, /新建浏览器空间/);
  assert.match(html, /data-testid="browser-hub-add-card"/);
  assert.equal(/侧栏网页/.test(html), false, "Hub must not expose competing sidebar browser entry");
  assert.equal(/待处理/.test(html), false, "Hub must not duplicate handoff counter outside filter tabs");
  assert.match(html, /class="pk-dialog bhub-dialog"/);

  // Valid ARIA: cards use <article class="bhub-card"> with sibling action buttons (zero nested buttons / role="button" on cards)
  assert.match(html, /<article class="bhub-card is-handoff"/);
  assert.match(html, /<button type="button" class="bhub-card-main"/);
  assert.equal(/<div[^>]*role="button"[^>]*class="bhub-card/.test(html), false);
  // Ensure bhub-card-actions is rendered as a sibling after </button>, never nested inside bhub-card-main
  assert.match(html, /<\/button><div class="bhub-card-actions">/);
  // Ensure host tag sits inside bhub-preview rather than crowding bhub-card-foot
  assert.match(html, /<div class="bhub-preview">[\s\S]*?<span class="bhub-host-tag"/);

  // Guardrails: zero emoji and zero visible raw native form primitives (Radix Select renders only an aria-hidden proxy)
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false, "BrowserSpacesHub must contain zero emoji");
  assert.match(html, /pk-select-trigger/);
  assert.equal(/<select\b(?![^>]*aria-hidden="true")/i.test(html), false, "Must not render visible native <select>");
  assert.equal(/type="checkbox"/i.test(html), false, "Must not render raw checkbox");

  // Compact single-space layout hides filter tabs & search box to avoid visual clutter
  const compactHtml = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(BrowserSpacesHub, { previewSpaces: [sampleSpaces[2]!] }),
    ),
  );
  assert.match(compactHtml, /max-width:880px|max-width:640px/);
  assert.equal(/bhub-filter-seg/.test(compactHtml), false, "Single normal space should hide filter bar");
  assert.equal(/bhub-search-wrap/.test(compactHtml), false, "Small hub should hide search bar");

  // Also verify zero-friction AI Browser Engine activation banner renders cleanly when a host is disabled
  const disabledHtml = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(BrowserSpacesHub, {
        previewSpaces: [],
        disabledHostNames: ["workstation"],
      }),
    ),
  );
  assert.match(disabledHtml, /开启 AI 浏览器引擎/);
  assert.match(disabledHtml, /workstation 尚未开启 AI 浏览器引擎/);
  assert.equal(/\p{Extended_Pictographic}/u.test(disabledHtml), false);
});

test("countBrowserHandoffSpaces deduplicates live portal handoffs and cached hub poll results", () => {
  const count = countBrowserHandoffSpaces(
    {
      "ptl-aib-ai-2": {
        id: "ptl-aib-ai-2",
        hostId: "host-a",
        kind: "browser",
        title: "OAuth",
        canInteract: true,
        createdAt: 1,
        updatedAt: 2,
        aiBrowserSpaceId: "ai-2",
        aiBrowserOwnership: "agentHandoff",
      },
    },
    {
      spacesByHost: {
        "host-a": [
          {
            id: "ai-2",
            name: "OAuth",
            kind: "ai",
            ownership: "agentHandoff",
            pages: [],
          },
          {
            id: "ai-3",
            name: "Checkout",
            kind: "ai",
            ownership: "agentHandoff",
            pages: [],
          },
        ],
      },
      enabledByHost: { "host-a": true },
      updatedAt: 10,
    },
  );
  assert.equal(count, 2);
});

test("pickSplitPartnerAgentKey never steals an agent from another workspace and globalPinned split tabs stay workspace-scoped", async () => {
  const { pickSplitPartnerAgentKey, visibleTabsForSpace } = await import("../src/shell/shellStore.ts");

  const agentInWsY = { key: "host-a/hc:y1", deviceId: "host-a", where: "wsY / worker" };
  const agentInWsX = { key: "host-a/hc:x1", deviceId: "host-a", where: "wsX / worker" };

  // When current workspace wsX has NO agent, pickSplitPartnerAgentKey MUST return null (never steal wsY's agent on host-a!)
  const tabsOnlyWsY: any[] = [
    { id: "tab-y", kind: "agent", agentKey: agentInWsY.key },
    { id: "tab-br", kind: "ai-browser", hostId: "host-a", spaceId: "ai-1", spaceKey: "host-a\u0000wsX", title: "OAuth" },
  ];
  assert.equal(
    pickSplitPartnerAgentKey(tabsOnlyWsY, "host-a\u0000wsX", [agentInWsY], undefined, "tab-br"),
    null,
  );

  // When wsX DOES have an agent, pickSplitPartnerAgentKey picks wsX's agent
  assert.equal(
    pickSplitPartnerAgentKey(tabsOnlyWsY, "host-a\u0000wsX", [agentInWsY, agentInWsX], undefined, "tab-br"),
    agentInWsX.key,
  );

  // A split tab containing a globalPinned browser pane + a wsX agent MUST NOT leak wsX's agent into wsY!
  const splitWithPinnedBrowser: any = {
    id: "tab-split",
    kind: "agent",
    agentKey: agentInWsX.key,
    split: {
      focusedPaneId: "p1",
      root: {
        type: "split",
        id: "r1",
        axis: "row",
        weight: 1,
        children: [
          { type: "leaf", id: "p1", weight: 1, content: { kind: "agent", agentKey: agentInWsX.key } },
          {
            type: "leaf",
            id: "p2",
            weight: 1,
            content: { kind: "ai-browser", hostId: "host-a", spaceId: "ai-1", title: "OAuth", globalPinned: true },
          },
        ],
      },
    },
  };
  const standalonePinned: any = {
    id: "tab-pin",
    kind: "ai-browser",
    hostId: "host-a",
    spaceId: "ai-2",
    title: "Pinned",
    globalPinned: true,
  };
  const lookup = (k: string) => (k === agentInWsX.key ? agentInWsX : k === agentInWsY.key ? agentInWsY : undefined);
  const visInWsX = visibleTabsForSpace([splitWithPinnedBrowser, standalonePinned], "host-a\u0000wsX", lookup);
  const visInWsY = visibleTabsForSpace([splitWithPinnedBrowser, standalonePinned], "host-a\u0000wsY", lookup);
  assert.deepEqual(visInWsX.map((t) => t.id), ["tab-split", "tab-pin"]);
  assert.deepEqual(visInWsY.map((t) => t.id), ["tab-pin"]);
});
