/**
 * Permanent regression, seeded PBT, and real Headless Chrome E2E suite for P0 #6:
 * Deletion & Non-Resurrection across immediate reload and stale snapshot replay.
 *
 * Covers:
 *  1. Duplicate split file preview tabs (`AGENTS.md` × 2): split dedupe, `"local"` vs `"host/hc:1"`
 *     canonical matching, corrupt persisted snapshot collapsing, `reconcileHostHerdrDoc` dedupe,
 *     and synchronous `localStorage` flush on `closeTab` / `closeTabPane`.
 *  2. Workspace space deletion (empty & non-empty): persisted tombstones, `closeTabsForSpace`
 *     with `spacesMap`, `buildHostSpaces` filtering stale `spaces.list` + orphan agents,
 *     `reconcileHostHerdrDoc` blocking stale `herdr-app` docs, `uiStateSync` +
 *     `applyRemoteFocusPositionToShell` refusing deleted `selectedSpaceKey`, and admitting
 *     genuinely recreated spaces with a fresh `spaceId`.
 *  3. AI & Native browser space deletion: persisted tombstones across reload, synchronous
 *     `hp-browser-spaces-v1` flush even inside the 120ms coalesce window, topbar badge 1 -> 0
 *     eviction, and out-of-order stale `onBrowserAiState` / `browserHubCacheStore` non-resurrection.
 *  4. Seeded Property-Based Test (300 deterministic random delete/split/replay steps).
 *  5. Real Headless Google Chrome E2E: real DOM clicks -> `Page.reload()` (0ms delay) ->
 *     stale snapshot replay -> 0 resurrected file tabs, spaces, or browser spaces.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import type { Agent, Device, HerdrDoc, SpaceInfo } from "@herdr-pocket/protocol";
import type { ShellTab } from "../src/shell/shellStore.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

// Install an in-memory Web Storage polyfill before importing stores so Node unit tests exercise
// the exact same synchronous localStorage persistence and reload paths as Chromium.
const storageBacking = new Map<string, string>();
if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return storageBacking.size;
      },
      clear() {
        storageBacking.clear();
      },
      getItem(k: string) {
        return storageBacking.has(k) ? storageBacking.get(k)! : null;
      },
      key(i: number) {
        return Array.from(storageBacking.keys())[i] ?? null;
      },
      removeItem(k: string) {
        storageBacking.delete(k);
      },
      setItem(k: string, v: string) {
        storageBacking.set(k, String(v));
      },
    } satisfies Storage,
  });
}

const {
  DELETION_TOMBSTONES_STORAGE_KEY,
  clearBrowserSpaceDeleted,
  clearDeletionTombstonesForTest,
  isBotRoomDeleted,
  isBrowserSpaceDeleted,
  isBrowserSpaceIdDeleted,
  isProjectBotDeleted,
  isSpaceDeleted,
  isSpaceKeyDeleted,
  markBotRoomDeleted,
  markBrowserSpaceDeleted,
  markProjectBotDeleted,
  markSpaceDeleted,
  pruneDeletedRoomFromBotSideSurface,
} = await import("../src/lib/deletionTombstones.ts");
const {
  botCollaborationStore,
  deleteBotRoom,
  loadBotRoomMessages,
  loadBotRooms,
  openDirectBotRoom,
  resetBotCollaborationSession,
} = await import("../src/lib/botCollaborationClient.ts");
const { dirtyFilePanesStore, setDirtyFilePaneState } = await import("../src/shell/dirtyFilePanes.ts");
const { localHostIdStore } = await import("../src/lib/fonts.ts");
const { collectTabCloseGuards } = await import("../src/shell/tabCloseGuard.ts");
const {
  botSideSurfaceStore,
  resetBotSideSurface,
  setBotSideDraft,
  setBotSideScrollTop,
} = await import("../src/lib/botLifecycle.ts");
const {
  deleteProjectBot,
  loadProjectBotOverview,
  projectBotStore,
  resetProjectBotSession,
} = await import("../src/lib/projectBotClient.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const {
  browserSpacesStore,
  createUserBrowserSpace,
  deleteBrowserSpace,
  installBrowserAiBridgeListeners,
  selectBrowserSpace,
} = await import("../src/lib/browserSpaces.ts");
const { countBrowserTopbarSummary } = await import("../src/lib/browserTabBadges.ts");
const { clientConfigStore } = await import("../src/lib/config.ts");
const { native } = await import("../src/lib/native.ts");
const { liveStore } = await import("../src/lib/store.ts");
const {
  applyRemoteUiState,
  clearSyncedUiStateForTest,
  syncedUiStateStore,
} = await import("../src/lib/uiStateSync.ts");
const { resetWorkspacePersistForTest } = await import("../src/lib/workspacePersist.ts");
const {
  dedupeFileTabs,
  pruneTombstonedShellTabs,
  sameFile,
} = await import("../src/shell/fileTabDedupe.ts");
const {
  applyRemoteFocusPositionToShell,
  closeBrowserSpaceTabs,
  closeTab,
  closeTabPane,
  closeTabsForSpace,
  flushShellPersistenceNow,
  hasDirtyFileLeaf,
  openAgentTab,
  openAiBrowserTab,
  openFileTab,
  reconcileHostHerdrDoc,
  setSelectedSpace,
  shellStore,
  splitActivePaneWithContent,
  splitTabPane,
  tabLeaves,
  tabRootNode,
} = await import("../src/shell/shellStore.ts");
const { buildHostSpaces } = await import("../src/shell/spaceSync.ts");
const {
  browserHubCacheStore,
  getDeletedHubSpaceKeys,
  markHubSpaceDeleted,
} = await import("../src/components/BrowserSpacesHub.tsx");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_RETRY_COUNT = 15;
const RM_RETRY_DELAY_MS = 100;

const HOST_ALPHA = "host-alpha";
const SPACE_TEST_ID = "sp-test-01";
const SPACE_TEST_NAME = "测试";
const SPACE_TEST_KEY = `${HOST_ALPHA}\u0000${SPACE_TEST_NAME}`;
const SPACE_KEEP_ID = "sp-keep-02";
const SPACE_KEEP_NAME = "保留空间";
const SPACE_KEEP_KEY = `${HOST_ALPHA}\u0000${SPACE_KEEP_NAME}`;

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    id: overrides.key.split("/")[1] ?? "hc:a1",
    name: "demo-agent",
    title: "Demo Agent",
    where: SPACE_TEST_NAME,
    cwd: "/workspace/demo",
    harness: "codex",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
    ...overrides,
  } as Agent;
}

function makeDevice(id: string, name = "Demo Mac"): Device {
  return {
    id,
    name,
    kind: "host",
    online: true,
    lastSeen: Date.now(),
  } as Device;
}

function resetAllStores(): void {
  localHostIdStore.set(HOST_ALPHA);
  clearDeletionTombstonesForTest();
  clearSyncedUiStateForTest();
  resetWorkspacePersistForTest();
  localStorage.clear();
  liveStore.set({
    devices: { [HOST_ALPHA]: makeDevice(HOST_ALPHA) },
    agents: {},
    spaces: {},
    rev: 0,
  });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    panel: null,
    panelBySpace: {},
    peek: null,
    peekReturnByTab: {},
    assistantInlineBrowser: null,
  });
  flushShellPersistenceNow();
  browserSpacesStore.set({ spaces: [], activeSpaceId: "", bookmarks: [] });
  browserHubCacheStore.set({
    spacesByHost: {},
    enabledByHost: {},
    polledHosts: {},
    updatedAt: 0,
    deletedVersion: 0,
  });
}

afterEach(() => {
  resetAllStores();
});
resetAllStores();

// ---------------------------------------------------------------------------
// 1. Path #1: Duplicate Split File Preview Tabs (`AGENTS.md` × 2)
// ---------------------------------------------------------------------------

describe("Path #1: Duplicate split file preview tabs prevention & immediate close flush", () => {
  test("splitting an already-open file consolidates standalone tabs and never inserts duplicate file panes", () => {
    const a1 = makeAgent({ key: `${HOST_ALPHA}/hc:a1`, deviceId: HOST_ALPHA, where: SPACE_TEST_NAME, cwd: "/workspace/demo" });
    liveStore.set({
      devices: { [HOST_ALPHA]: makeDevice(HOST_ALPHA) },
      agents: { [HOST_ALPHA]: [a1] },
      spaces: { [HOST_ALPHA]: [{ id: SPACE_TEST_ID, name: SPACE_TEST_NAME, folder: "/workspace/demo" }] },
      rev: 1,
    });
    setSelectedSpace(SPACE_TEST_KEY);
    openAgentTab(a1.key, "chat");
    const agentTabId = shellStore.get().active!;

    // 1. Open AGENTS.md as a standalone tab
    openFileTab(a1.key, "AGENTS.md", "AGENTS.md", { absPath: "/workspace/demo/AGENTS.md", spaceKey: SPACE_TEST_KEY });
    assert.equal(shellStore.get().tabs.length, 2, "agent tab + 1 standalone file tab");

    // 2. Re-open same AGENTS.md via `"local"` agentKey with same absPath & spaceKey -> must NOT duplicate
    openFileTab("local", "/workspace/demo/AGENTS.md", "AGENTS.md", { absPath: "/workspace/demo/AGENTS.md", spaceKey: SPACE_TEST_KEY });
    const allFileLeavesAfterReopen = shellStore.get().tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.equal(allFileLeavesAfterReopen.length, 1, "local + host open of same AGENTS.md must stay deduplicated");

    // 3. Split AGENTS.md beside agent tab -> absorbs standalone file tab cleanly (still strictly 1 AGENTS.md leaf!)
    const splitPaneId = splitTabPane(agentTabId, null, "right", {
      kind: "file",
      agentKey: a1.key,
      path: "AGENTS.md",
      title: "AGENTS.md",
      absPath: "/workspace/demo/AGENTS.md",
      spaceKey: SPACE_TEST_KEY,
    });
    assert.ok(splitPaneId, "splitTabPane must return focused pane id");
    const tabsAfterSplit = shellStore.get().tabs;
    assert.equal(tabsAfterSplit.length, 1, "standalone duplicate AGENTS.md tab must be consolidated into split");
    assert.equal(
      tabsAfterSplit.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file").length,
      1,
      "strictly 1 AGENTS.md leaf after split",
    );

    // 4. Attempting to split the exact same AGENTS.md a second time inside the same tab focuses existing leaf (0 duplicates)
    splitActivePaneWithContent("down", {
      kind: "file",
      agentKey: "local",
      path: "/workspace/demo/AGENTS.md",
      title: "AGENTS.md",
      absPath: "/workspace/demo/AGENTS.md",
      spaceKey: SPACE_TEST_KEY,
    });
    const secondSplitId = splitTabPane(agentTabId, null, "down", {
      kind: "file",
      agentKey: a1.key,
      path: "./AGENTS.md",
      title: "AGENTS.md",
    });
    assert.equal(secondSplitId, splitPaneId, "splitting same file again must return existing leaf id");
    assert.equal(
      shellStore.get().tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file").length,
      1,
      "still strictly 1 AGENTS.md leaf",
    );

    // 5. Closing the file pane flushes localStorage synchronously (0ms — no 120ms debounce window!)
    closeTabPane(agentTabId, splitPaneId!);
    const rawSaved = localStorage.getItem("herdr-pocket-shell");
    assert.ok(rawSaved, "shell persistence must flush synchronously on closeTabPane");
    const saved = JSON.parse(rawSaved!) as { tabs: ShellTab[] };
    const savedFileLeaves = saved.tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.equal(savedFileLeaves.length, 0, "closed AGENTS.md pane must be absent from localStorage immediately");
  });

  test("dedupeFileTabs collapses legacy corrupt duplicate AGENTS.md tabs and split panes cleanly", () => {
    const treeOps = {
      root: tabRootNode,
      apply: (tab: ShellTab, root: ReturnType<typeof tabRootNode>, focus?: string) => {
        if (root.type === "leaf") {
          const { split: _drop, ...rest } = tab;
          return rest;
        }
        return { ...tab, split: { root, focusedPaneId: focus ?? tab.split?.focusedPaneId ?? root.id } };
      },
    };
    const corruptTabs: ShellTab[] = [
      {
        id: `f:${HOST_ALPHA}/hc:a1:AGENTS.md`,
        kind: "file",
        agentKey: `${HOST_ALPHA}/hc:a1`,
        path: "AGENTS.md",
        absPath: "/workspace/demo/AGENTS.md",
        title: "AGENTS.md",
        spaceKey: SPACE_TEST_KEY,
      },
      {
        id: `f:${HOST_ALPHA}/hc:a1:AGENTS.md~1`,
        kind: "file",
        agentKey: "local",
        path: "/workspace/demo/AGENTS.md",
        absPath: "/workspace/demo/AGENTS.md",
        title: "AGENTS.md",
        spaceKey: SPACE_TEST_KEY,
      },
      {
        id: "mixed-split",
        kind: "agent",
        agentKey: `${HOST_ALPHA}/hc:a1`,
        mode: "chat",
        split: {
          focusedPaneId: "p-file-dup",
          root: {
            type: "split",
            id: "s-1",
            axis: "row",
            weight: 1,
            children: [
              { type: "leaf", id: "p-agent", weight: 1, content: { kind: "agent", agentKey: `${HOST_ALPHA}/hc:a1`, mode: "chat" } },
              {
                type: "leaf",
                id: "p-file-dup",
                weight: 1,
                content: { kind: "file", agentKey: `${HOST_ALPHA}/hc:a1`, path: "./AGENTS.md", title: "AGENTS.md", spaceKey: SPACE_TEST_KEY },
              },
            ],
          },
        },
      },
    ];

    const res = dedupeFileTabs(corruptTabs, treeOps, { lookupCwd: () => "/workspace/demo", localHostId: HOST_ALPHA });
    const remainingFiles = res.tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.equal(remainingFiles.length, 1, "all 3 duplicate AGENTS.md occurrences must collapse to 1");
    assert.equal(res.removedIds.has(`f:${HOST_ALPHA}/hc:a1:AGENTS.md~1`), true);
    assert.equal(res.remap.get(`f:${HOST_ALPHA}/hc:a1:AGENTS.md~1`), `f:${HOST_ALPHA}/hc:a1:AGENTS.md`);
    assert.equal(
      sameFile(
        { kind: "file", agentKey: "local", path: "/workspace/demo/AGENTS.md", absPath: "/workspace/demo/AGENTS.md", title: "AGENTS.md", spaceKey: SPACE_TEST_KEY },
        `${HOST_ALPHA}/hc:a1`,
        "AGENTS.md",
        "/workspace/demo/AGENTS.md",
        { existingCwd: "/workspace/demo", localHostId: HOST_ALPHA, spaceKey: SPACE_TEST_KEY },
      ),
      true,
    );
  });

  test("reconcileHostHerdrDoc never creates duplicate file tabs via retainLocalPanes", () => {
    const a1 = makeAgent({ key: `${HOST_ALPHA}/hc:a1`, deviceId: HOST_ALPHA, where: SPACE_TEST_NAME, cwd: "/workspace/demo" });
    const a2 = makeAgent({ key: `${HOST_ALPHA}/hc:a2`, deviceId: HOST_ALPHA, where: SPACE_TEST_NAME, cwd: "/workspace/demo" });
    liveStore.set({
      devices: { [HOST_ALPHA]: makeDevice(HOST_ALPHA) },
      agents: { [HOST_ALPHA]: [a1, a2] },
      spaces: { [HOST_ALPHA]: [{ id: SPACE_TEST_ID, name: SPACE_TEST_NAME, folder: "/workspace/demo" }] },
      rev: 1,
    });
    const lookup = (k: string) => [a1, a2].find((a) => a.key === k);
    const doc1: HerdrDoc = {
      spaces: [
        {
          id: SPACE_TEST_ID,
          name: SPACE_TEST_NAME,
          tabs: [{ id: "t1", name: "Main", root: { type: "block", id: "b1", size: { weight: 1 }, content: { terminal: "a1" } } }],
        },
      ],
    };
    reconcileHostHerdrDoc(HOST_ALPHA, doc1, lookup, liveStore.get().spaces[HOST_ALPHA]);
    const syncedTabId = shellStore.get().tabs[0]!.id;
    splitTabPane(syncedTabId, null, "right", {
      kind: "file",
      agentKey: a1.key,
      path: "AGENTS.md",
      absPath: "/workspace/demo/AGENTS.md",
      title: "AGENTS.md",
      spaceKey: SPACE_TEST_KEY,
    });
    // Now host doc changes shape (adding a2) -> retainLocalPanes peels AGENTS.md out, still strictly 1 AGENTS.md
    const doc2: HerdrDoc = {
      spaces: [
        {
          id: SPACE_TEST_ID,
          name: SPACE_TEST_NAME,
          tabs: [
            {
              id: "t1",
              name: "Main",
              root: {
                type: "split",
                id: "s1",
                direction: "horizontal",
                size: { weight: 1 },
                children: [
                  { type: "block", id: "b1", size: { weight: 1 }, content: { terminal: "a1" } },
                  { type: "block", id: "b2", size: { weight: 1 }, content: { terminal: "a2" } },
                ],
              },
            },
          ],
        },
      ],
    };
    reconcileHostHerdrDoc(HOST_ALPHA, doc2, lookup, liveStore.get().spaces[HOST_ALPHA]);
    const fileLeaves = shellStore.get().tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.equal(fileLeaves.length, 1, "reconcileHostHerdrDoc must keep strictly 1 AGENTS.md leaf");
  });
});

// ---------------------------------------------------------------------------
// 2. Path #2: Workspace Space Deletion & Non-Resurrection
// ---------------------------------------------------------------------------

describe("Path #2: Workspace space deletion tombstones & snapshot non-resurrection", () => {
  test("deleting a space closes spacesMap-resolved tabs, blocks stale spaces.list/orphans/herdrDoc/uiState, and allows recreated spaceId", () => {
    const a1 = makeAgent({
      key: `${HOST_ALPHA}/hc:a1`,
      deviceId: HOST_ALPHA,
      where: "",
      cwd: "/workspace/test-proj",
    });
    const aKeep = makeAgent({
      key: `${HOST_ALPHA}/hc:keep`,
      deviceId: HOST_ALPHA,
      where: SPACE_KEEP_NAME,
      cwd: "/workspace/keep",
    });
    const spaces: SpaceInfo[] = [
      { id: SPACE_TEST_ID, name: SPACE_TEST_NAME, folder: "/workspace/test-proj" },
      { id: SPACE_KEEP_ID, name: SPACE_KEEP_NAME, folder: "/workspace/keep" },
    ];
    liveStore.set({
      devices: { [HOST_ALPHA]: makeDevice(HOST_ALPHA) },
      agents: { [HOST_ALPHA]: [a1, aKeep] },
      spaces: { [HOST_ALPHA]: spaces },
      rev: 1,
    });
    const lookup = (k: string) => [a1, aKeep].find((a) => a.key === k);

    // Open synced tab + file tab in SPACE_TEST and a tab in SPACE_KEEP
    reconcileHostHerdrDoc(
      HOST_ALPHA,
      {
        spaces: [
          { id: SPACE_TEST_ID, name: SPACE_TEST_NAME, tabs: [{ id: "t1", name: "T1", root: { type: "block", id: "b1", size: { weight: 1 }, content: { terminal: "a1" } } }] },
          { id: SPACE_KEEP_ID, name: SPACE_KEEP_NAME, tabs: [{ id: "t2", name: "T2", root: { type: "block", id: "b2", size: { weight: 1 }, content: { terminal: "keep" } } }] },
        ],
      },
      lookup,
      spaces,
    );
    setSelectedSpace(SPACE_TEST_KEY, lookup, liveStore.get().spaces);
    openFileTab(a1.key, "AGENTS.md", "AGENTS.md", { absPath: "/workspace/test-proj/AGENTS.md", spaceKey: SPACE_TEST_KEY });

    // Delete SPACE_TEST
    markSpaceDeleted({ deviceId: HOST_ALPHA, spaceId: SPACE_TEST_ID, spaceName: SPACE_TEST_NAME, spaceKey: SPACE_TEST_KEY });
    closeTabsForSpace(SPACE_TEST_KEY, lookup, liveStore.get().spaces);

    assert.equal(shellStore.get().selectedSpace, null, "selectedSpace must clear when active space is deleted");
    assert.equal(
      shellStore.get().tabs.some((t) => t.docSpaceId === SPACE_TEST_ID || (t.kind === "file" && t.spaceKey === SPACE_TEST_KEY)),
      false,
      "all tabs in deleted space must close",
    );
    assert.equal(isSpaceDeleted(HOST_ALPHA, SPACE_TEST_ID, SPACE_TEST_NAME), true);
    assert.equal(isSpaceKeyDeleted(SPACE_TEST_KEY), true);
    assert.ok(localStorage.getItem(DELETION_TOMBSTONES_STORAGE_KEY), "tombstone must persist synchronously in localStorage");

    // Replay stale spaces.list + stale orphan agent -> MUST NOT resurrect deleted space
    const staleAgents = [
      makeAgent({ key: `${HOST_ALPHA}/hc:a1`, deviceId: HOST_ALPHA, where: SPACE_TEST_NAME, cwd: "/workspace/test-proj" }),
      aKeep,
    ];
    const rebuilt = buildHostSpaces(HOST_ALPHA, spaces, staleAgents, liveStore.get().devices);
    assert.deepEqual(rebuilt.map((s) => s.name), [SPACE_KEEP_NAME], "stale spaces.list & orphan agents must not resurrect deleted space");

    // Replay stale herdr-app doc -> MUST NOT resurrect tabs of deleted space
    reconcileHostHerdrDoc(
      HOST_ALPHA,
      {
        spaces: [
          { id: SPACE_TEST_ID, name: SPACE_TEST_NAME, tabs: [{ id: "t1", name: "T1", root: { type: "block", id: "b1", size: { weight: 1 }, content: { terminal: "a1" } } }] },
          { id: SPACE_KEEP_ID, name: SPACE_KEEP_NAME, tabs: [{ id: "t2", name: "T2", root: { type: "block", id: "b2", size: { weight: 1 }, content: { terminal: "keep" } } }] },
        ],
      },
      lookup,
      spaces,
    );
    assert.equal(
      shellStore.get().tabs.some((t) => t.docSpaceId === SPACE_TEST_ID),
      false,
      "stale herdr-app doc must not resurrect deleted space tabs",
    );

    // Replay stale cross-device ui_state focus pointing at deleted space -> MUST NOT re-select
    applyRemoteUiState(
      {
        version: 1,
        rev: 42,
        updatedAt: Date.now() + 5_000,
        lastFocus: {
          workbenchMode: "work",
          selectedSpaceKey: SPACE_TEST_KEY,
          selectedAgentKey: `${HOST_ALPHA}/hc:a1`,
          updatedAt: Date.now() + 5_000,
          sourceDeviceId: "other-device",
        },
      },
      { selfDeviceId: "this-device" },
    );
    assert.notEqual(
      syncedUiStateStore.get().pendingRemoteFocus?.selectedSpaceKey,
      SPACE_TEST_KEY,
      "uiStateSync must scrub deleted selectedSpaceKey from remote focus",
    );
    applyRemoteFocusPositionToShell(
      { workbenchMode: "work", selectedSpaceKey: SPACE_TEST_KEY, selectedAgentKey: `${HOST_ALPHA}/hc:a1`, updatedAt: Date.now() },
      { agentsByKey: new Map(staleAgents.map((a) => [a.key, a])), spacesMap: liveStore.get().spaces },
    );
    assert.notEqual(shellStore.get().selectedSpace, SPACE_TEST_KEY, "applyRemoteFocusPositionToShell must refuse tombstoned space");

    // Brand-new space explicitly recreated with same name `"测试"` but fresh spaceId -> MUST be admitted cleanly!
    const recreatedSpaces: SpaceInfo[] = [
      { id: "sp-fresh-recreated-99", name: SPACE_TEST_NAME, folder: "/workspace/new-test" },
      { id: SPACE_KEEP_ID, name: SPACE_KEEP_NAME, folder: "/workspace/keep" },
    ];
    const rebuiltAfterRecreate = buildHostSpaces(HOST_ALPHA, recreatedSpaces, [aKeep], liveStore.get().devices);
    assert.deepEqual(
      rebuiltAfterRecreate.map((s) => s.spaceId),
      ["sp-fresh-recreated-99", SPACE_KEEP_ID],
      "freshly recreated space with new spaceId must not be blocked by old spaceId tombstone",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Path #3: AI & Native Browser Space Deletion & Non-Resurrection
// ---------------------------------------------------------------------------

describe("Path #3: AI & Native browser space deletion, badge eviction & non-resurrection", () => {
  test("deleting AI & native browser spaces persists tombstones, flushes immediately within 120ms window, drops badge 1->0, and resists stale replays", () => {
    // Seed native user space + trigger an immediate earlier write so the 120ms coalesce window is active!
    const userSp = createUserBrowserSpace("用户浏览", "https://pocket.example.com/docs");
    selectBrowserSpace(userSp.id);
    // Delete immediately within the 120ms coalesce window
    deleteBrowserSpace(userSp.id);

    const rawBrowserStorage = localStorage.getItem("hp-browser-spaces-v1");
    assert.ok(rawBrowserStorage, "deleteBrowserSpace must synchronously flush hp-browser-spaces-v1");
    const parsedBrowserStorage = JSON.parse(rawBrowserStorage!) as { spaces: Array<{ id: string }> };
    assert.equal(
      parsedBrowserStorage.spaces.some((s) => s.id === userSp.id),
      false,
      "deleted user browser space must be absent from localStorage immediately",
    );
    assert.equal(isBrowserSpaceIdDeleted(userSp.id), true);

    // AI browser space lifecycle: active in hub cache + open tab -> badge shows 1
    const aiSpaceId = "ai-space-9001";
    browserHubCacheStore.set({
      spacesByHost: {
        [HOST_ALPHA]: [
          {
            id: aiSpaceId,
            name: "AI 调研空间",
            kind: "ai",
            ownership: "agentWorking",
            activePage: "p1",
            pages: [{ label: "p1", title: "Docs", url: "https://pocket.example.com", active: true }],
          },
        ],
      },
      enabledByHost: { [HOST_ALPHA]: true },
      polledHosts: { [HOST_ALPHA]: true },
      updatedAt: Date.now(),
      deletedVersion: 0,
    });
    openAiBrowserTab(HOST_ALPHA, aiSpaceId, "AI 调研空间");

    const beforeBadge = countBrowserTopbarSummary(
      browserHubCacheStore.get().spacesByHost,
      [],
      browserSpacesStore.get().spaces,
      shellStore.get().tabs,
      { onlineHostIds: new Set([HOST_ALPHA]), deletedSpaceKeys: getDeletedHubSpaceKeys() },
    );
    assert.equal(beforeBadge.totalSpaces, 1, "topbar badge must show 1 active AI browser space before delete");

    // Delete AI browser space (matching ShellWork onClosedSpace + BrowserSpacesHub handleDeleteSpace)
    markHubSpaceDeleted(HOST_ALPHA, aiSpaceId);
    deleteBrowserSpace(aiSpaceId);
    closeBrowserSpaceTabs({ kind: "ai", hostId: HOST_ALPHA, spaceId: aiSpaceId });
    flushShellPersistenceNow();

    assert.equal(isBrowserSpaceDeleted(HOST_ALPHA, aiSpaceId), true);
    assert.equal(getDeletedHubSpaceKeys().has(`${HOST_ALPHA}:${aiSpaceId}`), true);

    // Topbar badge MUST immediately drop 1 -> 0 even if a stale portal or stale hub map entry replays
    const afterBadge = countBrowserTopbarSummary(
      {
        [HOST_ALPHA]: [
          {
            id: aiSpaceId,
            name: "AI 调研空间",
            kind: "ai",
            ownership: "agentWorking",
            activePage: "p1",
            pages: [{ label: "p1", title: "Docs", url: "https://pocket.example.com", active: true }],
          },
        ],
      },
      [],
      browserSpacesStore.get().spaces,
      shellStore.get().tabs,
      { onlineHostIds: new Set([HOST_ALPHA]), deletedSpaceKeys: getDeletedHubSpaceKeys() },
    );
    assert.equal(afterBadge.totalSpaces, 0, "topbar badge must stay 0 against stale snapshots after deletion");

    // Out-of-order native AI snapshots (first empty, then stale containing deleted aiSpaceId) MUST NOT resurrect!
    clientConfigStore.set((prev) => ({ ...prev, config: { ...prev.config, plugins: { ...prev.config.plugins, aiBrowser: true } } }));
    let aiStateCb: ((snap: { enabled: boolean; activeSpaceId: string; spaces: Array<{ id: string; name: string; kind: "ai" | "user"; ownership: "agentWorking"; activePage: string; pages: Array<{ label: string; panelId: string; title: string; url: string }> }> }) => void) | null = null;
    const origOnState = native.onBrowserAiState;
    const origOnCmd = native.onBrowserAiCommand;
    (native as unknown as { onBrowserAiState: typeof origOnState }).onBrowserAiState = ((cb: typeof aiStateCb) => {
      aiStateCb = cb;
      return () => { aiStateCb = null; };
    }) as unknown as typeof origOnState;
    (native as unknown as { onBrowserAiCommand: typeof origOnCmd }).onBrowserAiCommand = (() => () => {}) as unknown as typeof origOnCmd;

    const cleanup = installBrowserAiBridgeListeners(() => {});
    try {
      assert.ok(aiStateCb, "AI bridge state listener must register");
      // Snapshot 1: empty (old buggy code cleared deletedSpaceIds here!)
      aiStateCb!({ enabled: true, activeSpaceId: "", spaces: [] });
      // Snapshot 2: stale out-of-order snapshot still containing deleted aiSpaceId
      aiStateCb!({
        enabled: true,
        activeSpaceId: aiSpaceId,
        spaces: [
          {
            id: aiSpaceId,
            name: "AI 调研空间",
            kind: "ai",
            ownership: "agentWorking",
            activePage: "p1",
            pages: [{ label: "p1", panelId: "p-ai-1", title: "Docs", url: "https://pocket.example.com" }],
          },
        ],
      });
      assert.equal(
        browserSpacesStore.get().spaces.some((s) => s.id === aiSpaceId),
        false,
        "stale out-of-order native AI snapshot must not resurrect deleted browser space",
      );
    } finally {
      cleanup();
      (native as unknown as { onBrowserAiState: typeof origOnState }).onBrowserAiState = origOnState;
      (native as unknown as { onBrowserAiCommand: typeof origOnCmd }).onBrowserAiCommand = origOnCmd;
    }

    // Prune tombstoned persisted tabs check
    const pruned = pruneTombstonedShellTabs(
      [{ id: `aib:${HOST_ALPHA}:${aiSpaceId}`, kind: "ai-browser", hostId: HOST_ALPHA, spaceId: aiSpaceId, title: "Ghost" }],
      { root: tabRootNode, apply: (t) => t },
    );
    assert.equal(pruned.tabs.length, 0, "persisted ai-browser tab for tombstoned space must be pruned on load");
    clearBrowserSpaceDeleted(aiSpaceId, HOST_ALPHA);
  });
});

// ---------------------------------------------------------------------------
// 4. Path #4: Project Bot & Collab Room Deletion Non-Resurrection & Side-Surface Cleanup
// ---------------------------------------------------------------------------

describe("Path #4: Collab project bot & room deletion idempotent 404, tombstones & side-surface cleanup", () => {
  test("deleteProjectBot treats 404 as idempotent, persists tombstone, blocks stale overview replay, and retires direct rooms without BotActivityPanel", async () => {
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();
    const relayUrl = "https://pocket.example.com";
    const ghostBotId = "bot-ghost-1";
    const directRoomId = "room-direct-ghost-1";
    const keepBotId = "bot-keep-2";

    resetProjectBotSession();
    resetBotCollaborationSession();
    resetBotSideSurface();
    settingsStore.set({ ...prevSettings, server: relayUrl });

    projectBotStore.set({
      overview: {
        generatedAt: Date.now(),
        llmCalls: 0,
        activeProjectId: ghostBotId,
        totalProjects: 2,
        totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
        projects: [
          {
            bot: {
              projectId: ghostBotId, name: "待删助理", repoPath: "/workspace/demo", color: "#e11d48",
              soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: false, createdAt: 100, updatedAt: 100,
            },
            counts: { needs_you: 0, working: 0, done: 0, canceled: 0 },
            totalItems: 0,
            latestUpdatedAt: 100,
          },
          {
            bot: {
              projectId: keepBotId, name: "保留助理", repoPath: "/workspace/keep", color: "#10b981",
              soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: false, createdAt: 101, updatedAt: 101,
            },
            counts: { needs_you: 0, working: 0, done: 0, canceled: 0 },
            totalItems: 0,
            latestUpdatedAt: 101,
          },
        ],
      },
      itemsByProject: {},
      loading: false,
      drawerOpen: true,
      drawerProjectId: ghostBotId,
      error: null,
    });
    botCollaborationStore.set((prev) => ({
      ...prev,
      rooms: [
        {
          roomId: directRoomId, name: "待删助理", kind: "direct", directBotId: ghostBotId,
          memberBotIds: [ghostBotId], leadBotId: ghostBotId, replyMode: "lead",
          sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [],
          createdAt: 100, updatedAt: 100,
        },
      ],
      activeRoomId: directRoomId,
      panelBotId: ghostBotId,
    }));
    setBotSideDraft(`collab:${encodeURIComponent(ghostBotId)}:${directRoomId}`, "未发送草稿");
    setBotSideScrollTop(`collab:${encodeURIComponent(ghostBotId)}:${directRoomId}`, 240);

    try {
      // Simulate server returning HTTP 404 on DELETE /api/project-bots/:id (already removed on another device)
      // AND a stale GET overview containing ghostBotId!
      let delete404Hits = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url.includes(`/project-bots/${ghostBotId}`)) {
          delete404Hits += 1;
          return new Response(JSON.stringify({ error: { code: "not_found", message: "已不存在" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("/overview")) {
          return new Response(
            JSON.stringify({
              generatedAt: Date.now(),
              llmCalls: 0,
              activeProjectId: ghostBotId,
              totalProjects: 2,
              totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
              projects: [
                {
                  bot: { projectId: ghostBotId, name: "待删助理", repoPath: "/workspace/demo", color: "#e11d48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: false, createdAt: 100, updatedAt: 100 },
                  counts: { needs_you: 0, working: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 100,
                },
                {
                  bot: { projectId: keepBotId, name: "保留助理", repoPath: "/workspace/keep", color: "#10b981", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: false, createdAt: 101, updatedAt: 101 },
                  counts: { needs_you: 0, working: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 101,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      await deleteProjectBot(ghostBotId);

      assert.equal(delete404Hits, 1, "DELETE must actually hit /project-bots/:id and receive HTTP 404");
      assert.equal(isProjectBotDeleted(ghostBotId), true, "deleted project bot tombstone must persist in localStorage");
      assert.deepEqual(
        projectBotStore.get().overview?.projects.map((p) => p.bot.projectId),
        [keepBotId],
        "stale overview snapshot must not resurrect deleted project bot",
      );
      assert.equal(projectBotStore.get().overview?.activeProjectId, null, "deleted activeProjectId must clear");
      assert.equal(
        botCollaborationStore.get().rooms.some((r) => r.roomId === directRoomId),
        false,
        "direct room of deleted bot must be retired even without BotActivityPanel mounted",
      );
      assert.equal(isBotRoomDeleted(directRoomId), true, "direct room tombstone must persist");
      assert.equal(
        botSideSurfaceStore.get().draftByKey[`collab:${encodeURIComponent(ghostBotId)}:${directRoomId}`],
        undefined,
        "side-surface draft for retired direct room must be purged",
      );

      // Re-fetching stale overview after simulated reload still filters out ghostBotId via localStorage tombstone
      await loadProjectBotOverview();
      assert.deepEqual(
        projectBotStore.get().overview?.projects.map((p) => p.bot.projectId),
        [keepBotId],
      );
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetProjectBotSession();
      resetBotCollaborationSession();
      resetBotSideSurface();
    }
  });

  test("deleteBotRoom persists tombstone across reload, blocks stale loadBotRooms, and purges botSideSurfaceStore room/backStack/draft/scroll", async () => {
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();
    const relayUrl = "https://pocket.example.com";
    const groupRoomId = "room-group-del-1";
    const keepRoomId = "room-group-keep-2";

    resetBotCollaborationSession();
    resetBotSideSurface();
    settingsStore.set({ ...prevSettings, server: relayUrl });

    botCollaborationStore.set((prev) => ({
      ...prev,
      rooms: [
        {
          roomId: groupRoomId, name: "待删群聊", kind: "group", memberBotIds: ["b1", "b2"], leadBotId: "b1",
          replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [],
          createdAt: 100, updatedAt: 200,
        },
        {
          roomId: keepRoomId, name: "保留群聊", kind: "group", memberBotIds: ["b1", "b2"], leadBotId: "b1",
          replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [],
          createdAt: 100, updatedAt: 150,
        },
      ],
      activeRoomId: groupRoomId,
      webActiveRoomId: groupRoomId,
    }));
    botSideSurfaceStore.set((prev) => ({
      ...prev,
      tab: "room",
      roomId: groupRoomId,
      backStack: [
        { tab: "room", botId: null, roomId: groupRoomId, botSubTab: "chat" },
        { tab: "room", botId: null, roomId: keepRoomId, botSubTab: "chat" },
      ],
      draftByKey: { [`room:${groupRoomId}`]: "群聊草稿", [`room:${keepRoomId}`]: "保留草稿" },
      draftVersionByKey: { [`room:${groupRoomId}`]: 3, [`room:${keepRoomId}`]: 1 },
      scrollTopByKey: { [`room:${groupRoomId}`]: 480, [`room:${keepRoomId}`]: 120 },
    }));

    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url.includes(groupRoomId)) {
          return new Response(JSON.stringify({ ok: true, deleted: true, roomId: groupRoomId }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (method === "GET" && url.includes("/bot-rooms")) {
          // Stale server snapshot still returning deleted groupRoomId
          return new Response(
            JSON.stringify({
              rooms: [
                { roomId: groupRoomId, name: "待删群聊", kind: "group", memberBotIds: ["b1", "b2"], leadBotId: "b1", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [], createdAt: 100, updatedAt: 200 },
                { roomId: keepRoomId, name: "保留群聊", kind: "group", memberBotIds: ["b1", "b2"], leadBotId: "b1", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [], createdAt: 100, updatedAt: 150 },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      await deleteBotRoom(groupRoomId);

      assert.equal(isBotRoomDeleted(groupRoomId), true, "deleted room tombstone must persist in localStorage");
      const rawStorage = localStorage.getItem(DELETION_TOMBSTONES_STORAGE_KEY);
      assert.ok(rawStorage && rawStorage.includes(groupRoomId), "tombstone must be written synchronously to localStorage");

      const side = botSideSurfaceStore.get();
      assert.equal(side.tab, "assistant", "active deleted room tab must fall back to assistant");
      assert.equal(side.roomId, null, "deleted roomId must clear from botSideSurfaceStore");
      assert.deepEqual(side.backStack.map((f) => f.roomId), [keepRoomId], "deleted room frame must be pruned from backStack");
      assert.equal(side.draftByKey[`room:${groupRoomId}`], undefined);
      assert.equal(side.draftVersionByKey[`room:${groupRoomId}`], undefined);
      assert.equal(side.scrollTopByKey[`room:${groupRoomId}`], undefined);
      assert.equal(side.draftByKey[`room:${keepRoomId}`], "保留草稿", "unrelated room draft must remain intact");
      assert.equal(side.scrollTopByKey[`room:${keepRoomId}`], 120, "unrelated room scroll must remain intact");

      // Stale loadBotRooms replay MUST NOT resurrect deleted groupRoomId
      const roomsAfterReplay = await loadBotRooms({ kind: "group" });
      assert.deepEqual(roomsAfterReplay.map((r) => r.roomId), [keepRoomId], "stale loadBotRooms must not resurrect deleted room");

      // Pure helper & persisted tombstone check
      markProjectBotDeleted("bot-x");
      markBotRoomDeleted("room-x");
      assert.equal(isProjectBotDeleted("bot-x"), true);
      assert.equal(isBotRoomDeleted("room-x"), true);
      const pruned = pruneDeletedRoomFromBotSideSurface(side, keepRoomId);
      assert.equal(pruned.draftByKey[`room:${keepRoomId}`], undefined);
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetBotCollaborationSession();
      resetBotSideSurface();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Seeded Property-Based Test (300 deterministic random operations)
// ---------------------------------------------------------------------------

describe("Seeded PBT: deletion & dedupe invariants under interleaved opens/splits/deletes/replays", () => {
  test("never creates duplicate file leaves or resurrects tombstoned spaces across 300 seeded ops", () => {
    const filePool = ["AGENTS.md", "README.md", "src/index.ts", "docs/guide.md"];
    const spacePool = [
      { id: "sp-1", name: "测试", key: `${HOST_ALPHA}\u0000测试` },
      { id: "sp-2", name: "开发", key: `${HOST_ALPHA}\u0000开发` },
      { id: "sp-3", name: "发布", key: `${HOST_ALPHA}\u0000发布` },
    ];
    const browserPool = ["ai-b1", "ai-b2", "ai-b3"];

    assertProperty(
      makeGen((r) => ({
        value: Array.from({ length: 30 }, () => ({
          op: r.int(0, 7),
          fileIdx: r.int(0, filePool.length - 1),
          spaceIdx: r.int(0, spacePool.length - 1),
          browserIdx: r.int(0, browserPool.length - 1),
          useLocalKey: r.bool(),
        })),
        children: () => [],
      })),
      (steps) => {
        resetAllStores();
        const agents = spacePool.map((sp, i) =>
          makeAgent({ key: `${HOST_ALPHA}/hc:a${i + 1}`, deviceId: HOST_ALPHA, where: sp.name, cwd: `/workspace/${sp.id}` }),
        );
        const spacesInfo: SpaceInfo[] = spacePool.map((sp) => ({ id: sp.id, name: sp.name, folder: `/workspace/${sp.id}` }));
        liveStore.set({
          devices: { [HOST_ALPHA]: makeDevice(HOST_ALPHA) },
          agents: { [HOST_ALPHA]: agents },
          spaces: { [HOST_ALPHA]: spacesInfo },
          rev: 1,
        });
        const lookup = (k: string) => agents.find((a) => a.key === k);
        const deletedSpaceIds = new Set<string>();
        const deletedBrowserIds = new Set<string>();

        for (const step of steps) {
          const sp = spacePool[step.spaceIdx]!;
          const ag = agents[step.spaceIdx]!;
          const fileName = filePool[step.fileIdx]!;
          const absPath = `/workspace/${sp.id}/${fileName}`;
          const agentKey = step.useLocalKey ? "local" : ag.key;
          const bId = browserPool[step.browserIdx]!;

          if (step.op === 0 && !deletedSpaceIds.has(sp.id)) {
            openAgentTab(ag.key, "chat");
          } else if (step.op === 1 && !deletedSpaceIds.has(sp.id)) {
            openFileTab(agentKey, step.useLocalKey ? absPath : fileName, fileName, { absPath, spaceKey: sp.key });
          } else if (step.op === 2 && !deletedSpaceIds.has(sp.id)) {
            const active = shellStore.get().active;
            if (active) {
              splitTabPane(active, null, "right", {
                kind: "file",
                agentKey,
                path: step.useLocalKey ? absPath : fileName,
                absPath,
                title: fileName,
                spaceKey: sp.key,
              });
            }
          } else if (step.op === 3) {
            const firstTab = shellStore.get().tabs[0];
            if (firstTab) closeTab(firstTab.id);
          } else if (step.op === 4) {
            deletedSpaceIds.add(sp.id);
            markSpaceDeleted({ deviceId: HOST_ALPHA, spaceId: sp.id, spaceName: sp.name, spaceKey: sp.key });
            closeTabsForSpace(sp.key, lookup, liveStore.get().spaces);
          } else if (step.op === 5) {
            // Stale herdrDoc + spaces.list replay
            reconcileHostHerdrDoc(
              HOST_ALPHA,
              {
                spaces: spacePool.map((s, idx) => ({
                  id: s.id,
                  name: s.name,
                  tabs: [{ id: `t${idx}`, name: s.name, root: { type: "block", id: `b${idx}`, size: { weight: 1 }, content: { terminal: `a${idx + 1}` } } }],
                })),
              },
              lookup,
              spacesInfo,
            );
          } else if (step.op === 6) {
            deletedBrowserIds.add(bId);
            markHubSpaceDeleted(HOST_ALPHA, bId);
            deleteBrowserSpace(bId);
            closeBrowserSpaceTabs({ kind: "ai", hostId: HOST_ALPHA, spaceId: bId });
          } else if (step.op === 7 && !deletedBrowserIds.has(bId)) {
            openAiBrowserTab(HOST_ALPHA, bId, `Browser ${bId}`);
          }

          // Invariant 1: ZERO duplicate file leaves across all tabs!
          const seenFileAbs = new Set<string>();
          for (const t of shellStore.get().tabs) {
            for (const leaf of tabLeaves(t)) {
              if (leaf.content.kind === "file" && leaf.content.absPath) {
                assert.equal(
                  seenFileAbs.has(leaf.content.absPath),
                  false,
                  `duplicate file leaf detected for ${leaf.content.absPath}`,
                );
                seenFileAbs.add(leaf.content.absPath);
              }
            }
          }

          // Invariant 2: ZERO deleted spaces emitted by buildHostSpaces!
          const built = buildHostSpaces(HOST_ALPHA, spacesInfo, agents, liveStore.get().devices);
          for (const row of built) {
            assert.equal(
              deletedSpaceIds.has(row.spaceId ?? ""),
              false,
              `deleted space ${row.spaceId} resurrected in buildHostSpaces`,
            );
          }

          // Invariant 3: ZERO deleted browser spaces counted in topbar badge!
          const staleHub = {
            [HOST_ALPHA]: browserPool.map((id) => ({
              id,
              name: id,
              kind: "ai" as const,
              ownership: "agentWorking" as const,
              activePage: "p1",
              pages: [{ label: "p1", title: id, url: "https://pocket.example.com", active: true }],
            })),
          };
          const badge = countBrowserTopbarSummary(staleHub, [], browserSpacesStore.get().spaces, shellStore.get().tabs, {
            onlineHostIds: new Set([HOST_ALPHA]),
            deletedSpaceKeys: getDeletedHubSpaceKeys(),
          });
          assert.ok(
            badge.totalSpaces <= browserPool.length - deletedBrowserIds.size,
            `deleted browser space resurrected in badge: total=${badge.totalSpaces}, expected <= ${browserPool.length - deletedBrowserIds.size}`,
          );
        }
      },
      { runs: 10, seed: 20261229 },
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Real Headless Google Chrome E2E: Delete -> Page.reload() -> Stale Replay
// ---------------------------------------------------------------------------

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to bind ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
  );
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

class SimpleCdp {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly loadWaiters: Array<() => void> = [];
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "Page.loadEventFired") {
        while (this.loadWaiters.length) this.loadWaiters.shift()!();
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params.args ?? []));
      }
    });
  }

  static async launch(bin: string): Promise<SimpleCdp> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-del-cdp-"));
    const proc = spawn(
      bin,
      [
        "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
        "--no-default-browser-check", "--mute-audio", "--disable-background-networking",
        "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const finish = (err: Error | null, val?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        clearInterval(p);
        if (err) reject(err);
        else resolve(val!);
      };
      const t = setTimeout(() => finish(new Error(`Chrome boot timeout: ${stderr.slice(0, 200)}`)), CHROME_BOOT_TIMEOUT_MS);
      const p = setInterval(() => {
        const f = path.join(userDataDir, "DevToolsActivePort");
        if (!fs.existsSync(f)) return;
        const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
        if (Number.isInteger(n) && n > 0) finish(null, n);
      }, CDP_POLL_INTERVAL_MS);
      proc.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (m?.[1]) finish(null, Number(m[1]));
      });
      proc.on("error", (e) => finish(e));
      proc.on("exit", (code) => finish(new Error(`Chrome exit ${code}`)));
    });
    let wsUrl: string | undefined;
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline && !wsUrl) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        wsUrl = (list.find((x) => x.type === "page") ?? list[0])?.webSocketDebuggerUrl;
      } catch { /* retry */ }
      if (!wsUrl) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    assert.ok(wsUrl, "missing page WS url");
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("WS error")), { once: true });
    });
    const session = new SimpleCdp(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(
      `Timed out waiting for ${label} (pageErrors=${JSON.stringify(this.pageErrors)}, consoleErrors=${JSON.stringify(this.consoleErrors)})`,
    );
  }

  async reloadAndWaitReady(label: string): Promise<void> {
    await this.eval("window.__P0_READY__ = false");
    const loaded = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for Page.loadEventFired (${label})`)), CDP_STEP_TIMEOUT_MS);
      this.loadWaiters.push(() => { clearTimeout(t); resolve(); });
    });
    await this.send("Page.reload", { ignoreCache: true });
    await loaded;
    await this.waitUntil<boolean>("window.__P0_READY__ === true", label);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

const VIRTUAL_HARNESS_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
  <head><meta charset="UTF-8" /><title>P0 #6 Delete Non-Resurrection Harness</title></head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__p0_delete_harness__.tsx"></script>
  </body>
</html>`;

const VIRTUAL_HARNESS_TSX = `
import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  closeBrowserSpaceTabs, closeTab, closeTabsForSpace, flushShellPersistenceNow,
  openAiBrowserTab, openFileTab, reconcileHostHerdrDoc, setSelectedSpace, shellStore,
  splitTabPane, tabLeaves, applyRemoteFocusPositionToShell,
} from "/src/shell/shellStore.ts";
import { buildHostSpaces } from "/src/shell/spaceSync.ts";
import { markSpaceDeleted } from "/src/lib/deletionTombstones.ts";
import { browserSpacesStore, createUserBrowserSpace, deleteBrowserSpace } from "/src/lib/browserSpaces.ts";
import { browserHubCacheStore, getDeletedHubSpaceKeys, markHubSpaceDeleted } from "/src/components/BrowserSpacesHub.tsx";
import { countBrowserTopbarSummary } from "/src/lib/browserTabBadges.ts";
import { liveStore } from "/src/lib/store.ts";
import { localHostIdStore } from "/src/lib/fonts.ts";
import { applyRemoteUiState, syncedUiStateStore } from "/src/lib/uiStateSync.ts";

const HOST = "host-alpha";
localHostIdStore.set(HOST);
const SP_TEST = { id: "sp-test-01", name: "测试", folder: "/workspace/demo" };
const SP_KEEP = { id: "sp-keep-02", name: "保留空间", folder: "/workspace/keep" };
const SP_TEST_KEY = HOST + "\\u0000" + SP_TEST.name;
const AI_BROWSE_ID = "ai-browse-e2e-1";

const AGENT_TEST = {
  key: HOST + "/hc:a1", id: "hc:a1", deviceId: HOST, name: "tester", title: "Tester",
  where: SP_TEST.name, cwd: "/workspace/demo", harness: "codex", status: "idle", isShell: false, updatedAt: Date.now(),
};
const AGENT_KEEP = {
  key: HOST + "/hc:a2", id: "hc:a2", deviceId: HOST, name: "keeper", title: "Keeper",
  where: SP_KEEP.name, cwd: "/workspace/keep", harness: "codex", status: "idle", isShell: false, updatedAt: Date.now(),
};
const DEVICE = { id: HOST, name: "Demo Mac", kind: "host", online: true, lastSeen: Date.now() };

function seedLiveRuntime() {
  liveStore.set({
    devices: { [HOST]: DEVICE },
    agents: { [HOST]: [AGENT_TEST, AGENT_KEEP] },
    spaces: { [HOST]: [SP_TEST, SP_KEEP] },
    rev: Date.now(),
  });
  browserHubCacheStore.set((prev) => ({
    ...prev,
    spacesByHost: {
      [HOST]: [
        {
          id: AI_BROWSE_ID,
          name: "AI 浏览空间",
          kind: "ai",
          ownership: "agentWorking",
          activePage: "p1",
          pages: [{ label: "p1", title: "Pocket", url: "https://pocket.example.com", active: true }],
        },
      ],
    },
    enabledByHost: { [HOST]: true },
    polledHosts: { [HOST]: true },
    updatedAt: Date.now(),
  }));
}

seedLiveRuntime();

function App() {
  const shell = shellStore.use((s) => s);
  const live = liveStore.use((s) => s);
  const hub = browserHubCacheStore.use((s) => s);
  const bSpaces = browserSpacesStore.use((s) => s);
  useEffect(() => {
    (window as any).__P0_READY__ = true;
  }, []);

  const hostSpaces = buildHostSpaces(HOST, live.spaces[HOST], live.agents[HOST] ?? [], live.devices);
  const deletedBrowserKeys = getDeletedHubSpaceKeys();
  const badge = countBrowserTopbarSummary(hub.spacesByHost, [], bSpaces.spaces, shell.tabs, {
    onlineHostIds: new Set([HOST]),
    deletedSpaceKeys: deletedBrowserKeys,
  });
  const fileLeaves = shell.tabs.flatMap((t) => tabLeaves(t).map((l) => ({ tabId: t.id, leaf: l }))).filter((x) => x.leaf.content.kind === "file");

  return (
    <main data-testid="p0-delete-harness">
      <div data-testid="topbar-browser-badge">{badge.totalSpaces}</div>
      <div data-testid="selected-space">{shell.selectedSpace ?? ""}</div>

      <section data-testid="file-tabs">
        {fileLeaves.map(({ tabId, leaf }) => (
          <div key={tabId + ":" + leaf.id} data-testid="file-tab-row">
            <span>{leaf.content.kind === "file" ? leaf.content.title : ""}</span>
            <button
              type="button"
              data-testid="close-file-tab"
              onClick={() => closeTab(tabId)}
            >
              关闭
            </button>
          </div>
        ))}
      </section>

      <section data-testid="spaces-list">
        {hostSpaces.map((sp) => (
          <div key={sp.id} data-testid={"space-row-" + sp.name}>
            <span>{sp.name}</span>
            <button
              type="button"
              data-testid={"delete-space-" + sp.name}
              onClick={() => {
                markSpaceDeleted({ deviceId: sp.deviceId, spaceId: sp.spaceId, spaceName: sp.name, spaceKey: sp.id });
                const lookup = (k) => (liveStore.get().agents[HOST] ?? []).find((a) => a.key === k);
                closeTabsForSpace(sp.id, lookup, liveStore.get().spaces);
                liveStore.set((prev) => ({
                  ...prev,
                  spaces: { ...prev.spaces, [HOST]: (prev.spaces[HOST] ?? []).filter((x) => x.id !== sp.spaceId) },
                }));
                flushShellPersistenceNow();
              }}
            >
              删除空间
            </button>
          </div>
        ))}
      </section>

      <section data-testid="browser-spaces">
        <button
          type="button"
          data-testid="delete-ai-browser"
          onClick={() => {
            markHubSpaceDeleted(HOST, AI_BROWSE_ID);
            deleteBrowserSpace(AI_BROWSE_ID);
            closeBrowserSpaceTabs({ kind: "ai", hostId: HOST, spaceId: AI_BROWSE_ID });
            flushShellPersistenceNow();
          }}
        >
          删除 AI 浏览器空间
        </button>
        <button
          type="button"
          data-testid="delete-all-user-browsers"
          onClick={() => {
            for (const sp of [...browserSpacesStore.get().spaces]) {
              deleteBrowserSpace(sp.id);
              markHubSpaceDeleted("__local__", sp.id);
              closeBrowserSpaceTabs({ kind: "native", browserSpaceId: sp.id });
            }
            flushShellPersistenceNow();
          }}
        >
          删除用户浏览器空间
        </button>
      </section>
    </main>
  );
}

(window as any).__P0_API__ = {
  seedCorruptDuplicateAgentsMd() {
    localStorage.setItem("herdr-pocket-shell", JSON.stringify({
      tabs: [
        { id: "f:" + HOST + "/hc:a1:AGENTS.md", kind: "file", agentKey: HOST + "/hc:a1", path: "AGENTS.md", absPath: "/workspace/demo/AGENTS.md", title: "AGENTS.md", spaceKey: SP_TEST_KEY },
        { id: "f:" + HOST + "/hc:a1:AGENTS.md~1", kind: "file", agentKey: "local", path: "/workspace/demo/AGENTS.md", absPath: "/workspace/demo/AGENTS.md", title: "AGENTS.md", spaceKey: SP_TEST_KEY },
      ],
      active: "f:" + HOST + "/hc:a1:AGENTS.md~1",
      selectedSpace: SP_TEST_KEY,
      activeBySpace: {},
      navHistoryBySpace: {},
      panel: null,
      panelBySpace: {},
      panelWidth: 280,
    }));
  },
  openSplitAgentsMd() {
    const firstId = shellStore.get().tabs[0]?.id;
    if (firstId) {
      splitTabPane(firstId, null, "right", {
        kind: "file", agentKey: HOST + "/hc:a1", path: "AGENTS.md", absPath: "/workspace/demo/AGENTS.md", title: "AGENTS.md", spaceKey: SP_TEST_KEY,
      });
    } else {
      openFileTab(HOST + "/hc:a1", "AGENTS.md", "AGENTS.md", { absPath: "/workspace/demo/AGENTS.md", spaceKey: SP_TEST_KEY });
    }
  },
  openAiBrowser() {
    openAiBrowserTab(HOST, AI_BROWSE_ID, "AI 浏览空间");
    createUserBrowserSpace("用户空间", "https://pocket.example.com");
    flushShellPersistenceNow();
  },
  selectTestSpace() {
    setSelectedSpace(SP_TEST_KEY);
    flushShellPersistenceNow();
  },
  replayStaleSnapshots() {
    // 1. Stale spaces.list + orphan agents
    seedLiveRuntime();
    const lookup = (k) => [AGENT_TEST, AGENT_KEEP].find((a) => a.key === k);
    // 2. Stale herdr-app doc containing deleted SP_TEST
    reconcileHostHerdrDoc(HOST, {
      spaces: [
        { id: SP_TEST.id, name: SP_TEST.name, tabs: [{ id: "t-stale", name: "Stale", root: { type: "block", id: "b1", size: { weight: 1 }, content: { terminal: "a1" } } }] },
        { id: SP_KEEP.id, name: SP_KEEP.name, tabs: [{ id: "t-keep", name: "Keep", root: { type: "block", id: "b2", size: { weight: 1 }, content: { terminal: "a2" } } }] },
      ],
    }, lookup, [SP_TEST, SP_KEEP]);
    // 3. Stale cross-device ui_state focus pointing at deleted SP_TEST
    applyRemoteUiState({
      version: 1,
      rev: 99,
      updatedAt: Date.now() + 10_000,
      lastFocus: {
        workbenchMode: "work",
        selectedSpaceKey: SP_TEST_KEY,
        selectedAgentKey: AGENT_TEST.key,
        updatedAt: Date.now() + 10_000,
        sourceDeviceId: "peer-device",
      },
    }, { selfDeviceId: "desktop-e2e" });
    applyRemoteFocusPositionToShell(
      syncedUiStateStore.get().pendingRemoteFocus ?? { workbenchMode: "work", selectedSpaceKey: SP_TEST_KEY, selectedAgentKey: AGENT_TEST.key, updatedAt: Date.now() },
      { agentsByKey: new Map([[AGENT_TEST.key, AGENT_TEST], [AGENT_KEEP.key, AGENT_KEEP]]), spacesMap: { [HOST]: [SP_TEST, SP_KEEP] } },
    );
  },
  async flushFrame() {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  },
  snapshot() {
    return {
      fileRows: document.querySelectorAll('[data-testid="file-tab-row"]').length,
      testSpaceRows: document.querySelectorAll('[data-testid="space-row-测试"]').length,
      keepSpaceRows: document.querySelectorAll('[data-testid="space-row-保留空间"]').length,
      badgeText: document.querySelector('[data-testid="topbar-browser-badge"]')?.textContent?.trim() ?? "",
      selectedSpace: document.querySelector('[data-testid="selected-space"]')?.textContent ?? "",
      tabCount: shellStore.get().tabs.length,
    };
  },
};

createRoot(document.getElementById("root")!).render(<App />);
`;

describe("Real Headless Chrome E2E: Delete -> Page.reload() -> Stale Replay -> Zero Resurrection", () => {
  test("verifies duplicate AGENTS.md tab, space「测试」, and AI browser space never resurrect after reload & stale replay", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available");
      return;
    }

    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: SimpleCdp | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        logLevel: "silent",
        server: { host: "127.0.0.1", port, strictPort: true },
        plugins: [
          {
            name: "p0-delete-non-resurrection-harness",
            resolveId(id) {
              if (id === "/__p0_delete_harness__.tsx") return id;
              return null;
            },
            load(id) {
              if (id === "/__p0_delete_harness__.tsx") return VIRTUAL_HARNESS_TSX;
              return null;
            },
            configureServer(srv) {
              srv.middlewares.use(async (req, res, next) => {
                if (req.url === "/__p0_delete_harness__.html") {
                  const html = await srv.transformIndexHtml(req.url, VIRTUAL_HARNESS_HTML);
                  res.statusCode = 200;
                  res.setHeader("content-type", "text/html; charset=utf-8");
                  res.end(html);
                  return;
                }
                next();
              });
            },
          },
        ],
      });
      await vite.listen();

      cdp = await SimpleCdp.launch(chromeBin);
      const url = `http://127.0.0.1:${port}/__p0_delete_harness__.html`;
      await cdp.send("Page.navigate", { url });
      await cdp.waitUntil<boolean>("window.__P0_READY__ === true", "harness boot");

      // --- Scenario A: Duplicate AGENTS.md corrupt localStorage -> reload -> deduped to 1 -> split stays 1 -> click close -> immediate reload -> stays 0 ---
      await cdp.eval("window.__P0_API__.seedCorruptDuplicateAgentsMd()");
      await cdp.reloadAndWaitReady("reload after corrupt seed");

      const afterCorruptReload = await cdp.eval<{ fileRows: number }>("window.__P0_API__.snapshot()");
      assert.equal(afterCorruptReload.fileRows, 1, "corrupt duplicate AGENTS.md tabs must collapse to 1 on load");

      await cdp.eval("(() => { window.__P0_API__.openSplitAgentsMd(); return window.__P0_API__.flushFrame(); })()");
      const afterSplit = await cdp.eval<{ fileRows: number }>("window.__P0_API__.snapshot()");
      assert.equal(afterSplit.fileRows, 1, "splitting existing AGENTS.md must not create a 2nd file pane");

      await cdp.eval(`document.querySelector('[data-testid="close-file-tab"]').click()`);
      // Reload IMMEDIATELY (0ms wait!) to prove synchronous flush eliminated the 120ms resurrection race
      await cdp.reloadAndWaitReady("reload after closing AGENTS.md");
      await cdp.eval("(() => { window.__P0_API__.replayStaleSnapshots(); return window.__P0_API__.flushFrame(); })()");

      const afterFileCloseReload = await cdp.eval<{ fileRows: number }>("window.__P0_API__.snapshot()");
      assert.equal(afterFileCloseReload.fileRows, 0, "closed AGENTS.md tab must not resurrect after immediate reload & replay");

      // --- Scenario B: Delete Space「测试」-> immediate reload -> stale spaces.list/herdrDoc/uiState replay -> stays 0 ---
      await cdp.eval("(() => { window.__P0_API__.selectTestSpace(); return window.__P0_API__.flushFrame(); })()");
      const beforeSpaceDelete = await cdp.eval<{ testSpaceRows: number; keepSpaceRows: number }>("window.__P0_API__.snapshot()");
      assert.equal(beforeSpaceDelete.testSpaceRows, 1, "测试 space visible before deletion");
      assert.equal(beforeSpaceDelete.keepSpaceRows, 1, "保留空间 visible before deletion");

      await cdp.eval(`(() => { document.querySelector('[data-testid="delete-space-测试"]').click(); return window.__P0_API__.flushFrame(); })()`);
      const immediatelyAfterDelete = await cdp.eval<{ testSpaceRows: number }>("window.__P0_API__.snapshot()");
      assert.equal(immediatelyAfterDelete.testSpaceRows, 0, "测试 space must vanish immediately on click");

      await cdp.reloadAndWaitReady("reload after deleting space");
      await cdp.eval("(() => { window.__P0_API__.replayStaleSnapshots(); return window.__P0_API__.flushFrame(); })()");

      const afterSpaceReplay = await cdp.eval<{ testSpaceRows: number; keepSpaceRows: number; selectedSpace: string }>(
        "window.__P0_API__.snapshot()",
      );
      assert.equal(afterSpaceReplay.testSpaceRows, 0, "deleted 测试 space must NEVER resurrect after reload & stale replay");
      assert.equal(afterSpaceReplay.keepSpaceRows, 1, "non-deleted 保留空间 must remain intact");
      assert.notEqual(afterSpaceReplay.selectedSpace, SPACE_TEST_KEY, "deleted space must not be re-selected by stale ui_state");

      // --- Scenario C: Delete AI + User Browser Spaces -> topbar badge drops 3 -> 2 -> 0 -> immediate reload -> stale replay -> stays 0 ---
      await cdp.eval("(() => { window.__P0_API__.openAiBrowser(); return window.__P0_API__.flushFrame(); })()");
      const beforeBrowserDel = await cdp.eval<{ badgeText: string }>("window.__P0_API__.snapshot()");
      assert.equal(Number(beforeBrowserDel.badgeText), 3, "topbar badge must count AI + default + user browser spaces (3) before delete");

      await cdp.eval(`(() => { document.querySelector('[data-testid="delete-ai-browser"]').click(); return window.__P0_API__.flushFrame(); })()`);
      const afterAiDel = await cdp.eval<{ badgeText: string }>("window.__P0_API__.snapshot()");
      assert.equal(Number(afterAiDel.badgeText), 2, "topbar badge must drop 3 -> 2 immediately when AI browser space is deleted");

      await cdp.eval(`(() => { document.querySelector('[data-testid="delete-all-user-browsers"]').click(); return window.__P0_API__.flushFrame(); })()`);
      const afterAllDel = await cdp.eval<{ badgeText: string }>("window.__P0_API__.snapshot()");
      assert.equal(Number(afterAllDel.badgeText), 0, "topbar badge must drop 2 -> 0 immediately when all user browser spaces are deleted");

      // Reload immediately (0ms delay!) and replay stale hub snapshot containing AI_BROWSE_ID
      await cdp.reloadAndWaitReady("reload after deleting AI + user browser spaces");
      await cdp.eval("(() => { window.__P0_API__.replayStaleSnapshots(); return window.__P0_API__.flushFrame(); })()");

      const afterBrowserReplay = await cdp.eval<{ badgeText: string; tabCount: number; aiDeleted: boolean }>(`
        (() => {
          const snap = window.__P0_API__.snapshot();
          const rawT = JSON.parse(localStorage.getItem("${DELETION_TOMBSTONES_STORAGE_KEY}") || "{}");
          const aiDeleted = Array.isArray(rawT.browserSpaces) && rawT.browserSpaces.some((x) => x.spaceId === "ai-browse-e2e-1");
          return { ...snap, aiDeleted };
        })()
      `);
      assert.equal(afterBrowserReplay.aiDeleted, true, "AI browser tombstone must survive Page.reload() in localStorage");
      assert.equal(
        Number(afterBrowserReplay.badgeText),
        0,
        "deleted AI + user browser spaces must stay 0 across immediate Page.reload() & stale replay",
      );

      assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
      assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
    }
  });
});

describe("P0 #6 Wave8 counterexample regressions (multi-root, dirty-file guard, host isolation, collab races)", () => {
  afterEach(() => {
    resetAllStores();
    dirtyFilePanesStore.set({});
  });

  test("same relative path under different roots stay distinct; same root still dedupes", () => {
    openFileTab(`${HOST_ALPHA}/hc:1`, "draft.md", "draft.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/draft.md",
    });
    openFileTab(`${HOST_ALPHA}/hc:1`, "draft.md", "draft.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/new/draft.md",
    });
    const leaves = shellStore.get().tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.deepEqual(
      leaves.map((l) => (l.content.kind === "file" ? l.content.absPath : "")),
      ["/workspace/demo/draft.md", "/workspace/new/draft.md"],
    );
    // Re-opening same root collapses cleanly without duplicating
    openFileTab(`${HOST_ALPHA}/hc:1`, "draft.md", "draft.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/draft.md",
    });
    const afterSameRoot = shellStore.get().tabs.flatMap((t) => tabLeaves(t)).filter((l) => l.content.kind === "file");
    assert.equal(afterSameRoot.length, 2);
  });

  test("recreating a same-name space with fresh spaceId reconciles tombstones, focuses cleanly, and preserves files", () => {
    const dev: Device = { id: HOST_ALPHA, kind: "host", name: "HostA", online: true, createdAt: 1, lastSeenAt: 1 };
    const oldSp: SpaceInfo = { id: "sp-old", name: SPACE_TEST_NAME, folder: "/workspace/old" };
    markSpaceDeleted({ deviceId: HOST_ALPHA, spaceId: oldSp.id, spaceName: oldSp.name, spaceKey: SPACE_TEST_KEY });

    const freshSp: SpaceInfo = { id: "sp-fresh", name: SPACE_TEST_NAME, folder: "/workspace/new" };
    const spaces = { [HOST_ALPHA]: [freshSp] };
    liveStore.set({ devices: { [HOST_ALPHA]: dev }, agents: { [HOST_ALPHA]: [] }, spaces, rev: 2 });

    const sidebar = buildHostSpaces(HOST_ALPHA, [freshSp], [], { [HOST_ALPHA]: dev });
    assert.equal(sidebar.length, 1);
    assert.equal(sidebar[0]?.spaceId, "sp-fresh");
    assert.equal(isSpaceDeleted(HOST_ALPHA, "sp-old"), true, "old spaceId stays tombstoned");
    assert.equal(isSpaceKeyDeleted(SPACE_TEST_KEY), false, "name/key unbound once fresh spaceId exists");

    applyRemoteFocusPositionToShell(
      { workbenchMode: "work", selectedSpaceKey: SPACE_TEST_KEY, updatedAt: Date.now() },
      { agentsByKey: new Map(), spacesMap: spaces },
    );
    assert.equal(shellStore.get().selectedSpace, SPACE_TEST_KEY);
    openFileTab(`${HOST_ALPHA}/hc:1`, "draft.md", "draft.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/new/draft.md",
    });
    const surviving = pruneTombstonedShellTabs(shellStore.get().tabs, { root: tabRootNode, apply: (t) => t }).tabs;
    assert.equal(surviving.length, 1);
  });

  test("split/dirty-reopen preserves leaf.id and dirtyFilePanesStore guard without auto-saving", () => {
    let saveCalls = 0;
    openFileTab(`${HOST_ALPHA}/hc:1`, "draft.md", "draft.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/draft.md",
    });
    const firstLeaf = shellStore.get().tabs.flatMap((t) => tabLeaves(t)).find((l) => l.content.kind === "file")!;
    assert.ok(firstLeaf);
    setDirtyFilePaneState(firstLeaf.id, {
      paneId: firstLeaf.id,
      title: "draft.md",
      path: "/workspace/demo/draft.md",
      saveEdit: async () => {
        saveCalls += 1;
        return true;
      },
    });
    const content = firstLeaf.content;
    openFileTab(`${HOST_ALPHA}/hc:1`, "notes.md", "notes.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/notes.md",
    });
    const activeTabId = shellStore.get().active!;
    splitTabPane(activeTabId, null, "right", content);

    const guard = collectTabCloseGuards(shellStore.get().tabs, {
      allTabs: shellStore.get().tabs,
      findAgentByKey: () => undefined,
      dirtyFilesByPaneId: dirtyFilePanesStore.get(),
    });
    assert.deepEqual(guard.dirtyFiles.map((d) => d.paneId), [firstLeaf.id]);
    assert.equal(saveCalls, 0);
  });

  test("deleting a space preserves unsaved dirty files (detaching spaceKey, zero auto-save) while closing clean files", () => {
    let saveCalls = 0;
    openFileTab(`${HOST_ALPHA}/hc:1`, "dirty.md", "dirty.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/dirty.md",
    });
    openFileTab(`${HOST_ALPHA}/hc:1`, "clean.md", "clean.md", {
      spaceKey: SPACE_TEST_KEY,
      absPath: "/workspace/demo/clean.md",
    });
    const dirtyLeaf = shellStore
      .get()
      .tabs.flatMap((t) => tabLeaves(t))
      .find((l) => l.content.kind === "file" && l.content.path === "dirty.md")!;
    setDirtyFilePaneState(dirtyLeaf.id, {
      paneId: dirtyLeaf.id,
      title: "dirty.md",
      path: "/workspace/demo/dirty.md",
      saveEdit: async () => {
        saveCalls += 1;
        return true;
      },
    });

    markSpaceDeleted({ deviceId: HOST_ALPHA, spaceId: SPACE_TEST_ID, spaceName: SPACE_TEST_NAME, spaceKey: SPACE_TEST_KEY });
    const { preservedDirtyCount } = closeTabsForSpace(SPACE_TEST_KEY, () => undefined);
    assert.equal(preservedDirtyCount, 1);
    assert.equal(saveCalls, 0, "must never auto-save dirty edits on space close");

    const remainingLeaves = shellStore.get().tabs.flatMap((t) => tabLeaves(t));
    assert.equal(remainingLeaves.length, 1);
    assert.equal(remainingLeaves[0]?.id, dirtyLeaf.id);
    assert.equal(hasDirtyFileLeaf(shellStore.get().tabs[0]!), true);
    assert.equal(remainingLeaves[0]?.content.kind === "file" ? remainingLeaves[0].content.spaceKey : "bad", null);

    // Detached dirty leaf must also survive reload pruning even though SPACE_TEST_KEY is tombstoned
    const afterPrune = pruneTombstonedShellTabs(shellStore.get().tabs, { root: tabRootNode, apply: (t) => t }).tabs;
    assert.equal(afterPrune.length, 1);
  });

  test("browser space deletion tombstones are strictly host-scoped and idle flush preserves sibling-tab storage writes", () => {
    markBrowserSpaceDeleted("host-east", "sample");
    assert.equal(isBrowserSpaceDeleted("host-east", "sample"), true);
    assert.equal(isBrowserSpaceDeleted("host-west", "sample"), false, "deleting host-east:sample must NEVER kill host-west:sample");
    assert.equal(isBrowserSpaceIdDeleted("sample"), false, "host-scoped delete must not become wildcard");

    openAiBrowserTab("host-west", "sample", "West Sample");
    flushShellPersistenceNow();
    const savedOnce = localStorage.getItem("herdr-pocket-shell");
    assert.ok(savedOnce && savedOnce.includes("host-west"));
    // Idle flush with zero local mutation must NOT overwrite a newer sibling-tab localStorage write
    const externalWrite = JSON.stringify({ tabs: [], active: null, selectedSpace: null, activeBySpace: {}, navHistoryBySpace: {}, panel: null, panelBySpace: {}, panelWidth: 368 });
    localStorage.setItem("herdr-pocket-shell", externalWrite);
    flushShellPersistenceNow();
    assert.equal(localStorage.getItem("herdr-pocket-shell"), externalWrite);
    // Subsequent real local mutation MUST persist even if resulting JSON matches an earlier snapshot
    shellStore.set({ tabs: [], active: null });
    openAiBrowserTab("host-west", "sample", "West Sample");
    flushShellPersistenceNow();
    assert.equal(localStorage.getItem("herdr-pocket-shell"), savedOnce);
  });

  test("remote room deletion clears webActiveRoomId & botSideSurfaceStore, and late openDirectBotRoom cannot resurrect deleted bot", async () => {
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();
    settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
    resetBotCollaborationSession();
    resetProjectBotSession();
    resetBotSideSurface();

    let serverRooms = [
      { roomId: "room-team", name: "Team", kind: "group", memberBotIds: ["bot-east"], leadBotId: "bot-east", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [], createdAt: 100, updatedAt: 100 },
      { roomId: "room-keep", name: "Keep", kind: "group", memberBotIds: ["bot-west"], leadBotId: "bot-west", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, messages: [], createdAt: 100, updatedAt: 100 },
    ];
    let serverBots = ["bot-east", "bot-west"];
    const directArrived = Promise.withResolvers<void>();
    const directRelease = Promise.withResolvers<void>();

    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.includes("/bot-rooms") && !url.includes("/messages")) {
          return new Response(JSON.stringify({ rooms: serverRooms }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (method === "POST" && url.endsWith("/bot-rooms/direct")) {
          directArrived.resolve();
          await directRelease.promise;
          return new Response(
            JSON.stringify({
              room: { roomId: "direct:bot-east", name: "East", kind: "direct", directBotId: "bot-east", memberBotIds: ["bot-east"], leadBotId: "bot-east", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, runRevision: 1, busy: false, createdAt: 100, updatedAt: 100 },
              messages: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url.includes("/overview")) {
          return new Response(
            JSON.stringify({
              generatedAt: Date.now(), llmCalls: 0, activeProjectId: serverBots[0] ?? null, totalProjects: serverBots.length,
              totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
              projects: serverBots.map((id) => ({
                bot: { projectId: id, name: id, repoPath: "/workspace/demo", color: "#e11d48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: false, createdAt: 100, updatedAt: 100 },
                counts: { needs_you: 0, working: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 100,
              })),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      await loadProjectBotOverview();
      await loadBotRooms({ includeDirect: true });
      botCollaborationStore.set((prev) => ({ ...prev, webActiveRoomId: "room-team" }));
      botSideSurfaceStore.set((prev) => ({
        ...prev,
        tab: "room",
        roomId: "room-team",
        draftByKey: { ...prev.draftByKey, "room:room-team": "待清理草稿", "room:room-keep": "保留草稿" },
      }));

      // Another device removes room-team
      serverRooms = serverRooms.filter((r) => r.roomId !== "room-team");
      await loadBotRooms({ includeDirect: true });
      assert.equal(botCollaborationStore.get().webActiveRoomId, null, "webActiveRoomId must clear when room removed remotely");
      assert.equal(botSideSurfaceStore.get().roomId, null, "botSideSurfaceStore.roomId must clear when room removed remotely");
      assert.equal(botSideSurfaceStore.get().draftByKey["room:room-team"], undefined);
      assert.equal(botSideSurfaceStore.get().draftByKey["room:room-keep"], "保留草稿");

      // Uncached direct-room open starts while another device deletes bot-east
      const opening = openDirectBotRoom("bot-east");
      await directArrived.promise;
      serverBots = ["bot-west"];
      await loadProjectBotOverview();
      await loadBotRooms({ includeDirect: true });
      directRelease.resolve();
      const late = await opening;
      assert.equal(late, null, "late openDirectBotRoom must return null after bot removal");
      assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct:bot-east"), false);
      // Verify loadBotRoomMessages stays fenced for remotely deleted room
      const msgs = await loadBotRoomMessages("room-team");
      assert.equal(msgs, null);
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetBotCollaborationSession();
      resetProjectBotSession();
      resetBotSideSurface();
    }
  });
});
