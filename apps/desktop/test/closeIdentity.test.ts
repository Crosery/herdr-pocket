import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  closeTab, closeTabPane, closeTabsForSpace, commitTabSplitRoot, mergeTabIntoSplit, openAgentTab,
  openAiBrowserTab, openDiffTab, openFileTab, openPortalTab, openTasksTab, reconcileHostHerdrDoc,
  replaceAgentTabInPlace, resizeSplitPair, shellStore, splitTabPane, stableSplitLeafKeys, tabLeaves,
  tabRootNode, updateResolvedFilePanePath, type ShellTab,
} from "../src/shell/shellStore.ts";
import {
  clearPendingSplitPlacements, clearPendingTabPlacements, createHerdrDocSyncController,
  registerPendingTabPlacement, registerPendingSplitPlacement,
} from "../src/shell/herdrDocSync.ts";
import { hydrateWorkspaceState, resetWorkspacePersistForTest, WORKSPACE_STATE_KEY } from "../src/lib/workspacePersist.ts";
import type { HerdrDoc, HerdrDocNode } from "@herdr-pocket/protocol";

const host = "example";
const key = `${host}/hc:a`;
const workspace = "/workspace/demo";
const state = shellStore.get;
const file = (path: string) => ({ kind: "file" as const, agentKey: key, path, title: path });
const reset = () => shellStore.set({ tabs: [], active: null, activeBySpace: {}, selectedSpace: null, navHistoryBySpace: {} });
const leaves = () => state().tabs.flatMap(tabLeaves);
const active = () => state().tabs.find((tab) => tab.id === state().active)!;
function assertUnique() {
  const { tabs } = state();
  assert.equal(new Set(tabs.map((t) => t.id)).size, tabs.length);
  assert.equal(new Set(tabs.map((t) => t.mountKey ?? t.id)).size, tabs.length);
  assert.ok(!state().active || active());
}

beforeEach(reset);
afterEach(() => { reset(); clearPendingSplitPlacements(); clearPendingTabPlacements(); });

test("resolved aliases, normalized absolute paths, other devices and line focus", () => {
  const abs = `${workspace}/src/file`;
  openFileTab(key, "file", "file", { absPath: `${workspace}/file` });
  updateResolvedFilePanePath(key, "file", "src/file", workspace);
  openFileTab(key, "file", "file", { absPath: `${workspace}/file` });
  openFileTab(`${host}/hc:b`, "src/file", "file", { absPath: `${workspace}\\src\\dir\\..\\file`, line: 1 });
  assert.equal(leaves().length, 1);
  assert.equal(active().kind, "file");
  const tab = active();
  if (tab.kind !== "file") assert.fail();
  assert.equal(tab.absPath, abs);
  assert.equal(tab.path, "src/file");
  assert.equal(tab.line, 1);
  openFileTab("second/hc:a", "src/file", "file", { absPath: abs });
  assert.equal(leaves().length, 2);
  assertUnique();
});

test("resolving a split alias preserves the canonical editor, its sibling and navigation", () => {
  openFileTab(key, "src/file", "file", { absPath: `${workspace}/src/file` });
  const retained = active().id;
  openFileTab(key, "other", "other");
  const sibling = active().id;
  openFileTab(key, "file", "file");
  mergeTabIntoSplit(active().id, sibling, null, "right");
  updateResolvedFilePanePath(key, "file", "src/file", workspace);
  assert.equal(state().active, retained);
  assert.deepEqual(leaves().map(({ content }) => content.kind === "file" && content.path), ["src/file", "other"]);
  openFileTab(key, "file", "file");
  assert.equal(state().active, retained);
  assertUnique();
});

test("closing the original leaf and reopening its content never aliases the surviving tab", () => {
  const openers = [
    () => openFileTab(key, "first", "first"),
    () => openAgentTab(key),
    () => openTasksTab(),
    () => openDiffTab({ deviceId: host, cwd: workspace, path: "first", staged: false }),
    () => openPortalTab(host, key, "first"),
    () => openAiBrowserTab(host, "browser", "first"),
  ];
  for (const open of openers) {
    reset();
    open();
    const id = active().id;
    const pane = leaves()[0]!.id;
    splitTabPane(id, pane, "right", file("survivor"));
    closeTabPane(id, pane);
    closeTabPane(id, pane);
    assert.equal(leaves().length, 1);
    open();
    assert.equal(state().tabs.length, 2);
    assertUnique();
    closeTab(state().active!);
    assert.equal(state().active, id);
    assert.equal(leaves().length, 1);
  }
});

test("stale sash commits cannot resurrect removed panes or transfer editor keys", () => {
  openFileTab(key, "file", "file");
  const id = active().id;
  splitTabPane(id, null, "right", file("file"));
  splitTabPane(id, null, "right", file("file#1"));
  const oldKeys = stableSplitLeafKeys(leaves());
  assert.equal(new Set(oldKeys).size, leaves().length);
  const root = tabRootNode(active());
  closeTabPane(id, leaves()[0]!.id);
  commitTabSplitRoot(id, resizeSplitPair(root, root.id, 0, 1 / leaves().length));
  assert.deepEqual(stableSplitLeafKeys(leaves()), oldKeys.slice(1));
});

test("closing either space preserves only the other space's editor, regardless of current focus", () => {
  const spaces = [`${host}\0east`, `${host}\0west`];
  for (const spaceKey of spaces) {
    reset();
    openFileTab(key, "first", "first", { spaceKey: spaces[0] });
    splitTabPane(active().id, null, "right", { ...file("second"), spaceKey: spaces[1] });
    closeTabsForSpace(spaceKey, () => undefined);
    assert.equal(leaves().length, 1);
    const c = leaves()[0]!.content;
    assert.equal(c.kind === "file" && c.spaceKey, spaces.find((s) => s !== spaceKey));
  }
});

test("closing all tabs wins against a delayed workspace snapshot; malformed legacy IDs are repaired", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  } });
  try {
    resetWorkspacePersistForTest();
    const tabs: ShellTab[] = ["first", "second"].map((name) => ({ ...file(name), id: "duplicate", mountKey: "duplicate" }));
    storage.set(WORKSPACE_STATE_KEY, JSON.stringify({ shellState: { tabs } }));
    await hydrateWorkspaceState();
    assert.equal(state().tabs.length, tabs.length);
    assertUnique();
    for (const tab of state().tabs) closeTab(tab.id);
    await hydrateWorkspaceState();
    assert.deepEqual(state().tabs, []);
  } finally {
    resetWorkspacePersistForTest();
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

const block = (terminal: string): HerdrDocNode => ({ type: "block", id: terminal, content: { terminal } });
function doc(...terms: string[]): HerdrDoc {
  const root: HerdrDocNode = terms.length === 1 ? block(terms[0]!) : { id: "row", type: "row", children: terms.map(block) };
  return { spaces: [{ name: "demo", id: "space", folder: workspace, tabs: [{ id: "tab", name: "demo", root }] }] };
}
test("absorbed mount keys cannot be reused; optimistic replacement updates all active references", () => {
  openAgentTab(key);
  reconcileHostHerdrDoc(host, doc("a"));
  reconcileHostHerdrDoc(host, doc("b"));
  openAgentTab(key);
  assertUnique();
  reset();
  const pending = `${host}/pending:new`;
  openAgentTab(pending);
  splitTabPane(active().id, null, "right", file("file"));
  replaceAgentTabInPlace(pending, key);
  assertUnique();
  assert.ok(Object.values(state().activeBySpace).includes(active().id));
});

function controller(read: () => Promise<{ value: HerdrDoc; version: number }>, onConflict?: () => HerdrDoc) {
  const written: HerdrDoc[] = [];
  const ctrl = createHerdrDocSyncController({
    getDoc: read,
    async setDoc(_, value, version) {
      written.push(value);
      if (written.length === 1 && onConflict) return { ok: false, conflict: true, value: onConflict(), version: version + 1 };
      return { ok: true, version: version + 1 };
    },
    getDevices: () => ({}), getAgents: () => ({}), getSpaces: () => ({}),
  });
  return { ctrl, written };
}

test("an in-flight GET cannot undo a later close before or after the change listener runs", async () => {
  for (const notify of [false, true]) {
    reset();
    const response = { value: doc("a"), version: 1 };
    const gate = Promise.withResolvers<typeof response>();
    let first = true;
    const { ctrl, written } = controller(async () => first ? response : gate.promise);
    try {
      await ctrl.syncHost(host);
      first = false;
      const read = ctrl.syncHost(host);
      closeTab(active().id);
      if (notify) ctrl.handleShellChange();
      gate.resolve(response);
      await read;
      assert.deepEqual(state().tabs, []);
      assert.deepEqual(written.at(-1)?.spaces[0]?.tabs, []);
      assert.equal(ctrl.getSlotSnapshot(host)?.dirty, false);
      await ctrl.syncHost(host, { forcePull: true });
      assert.deepEqual(state().tabs, []);
    } finally { ctrl.reset(); }
  }
});

test("forced pull and CAS conflict preserve remote additions but not a closed split pane", async () => {
  const { ctrl, written } = controller(async () => ({ value: doc("a", "b"), version: 1 }), () => doc("a", "b", "c"));
  try {
    await ctrl.syncHost(host);
    registerPendingSplitPlacement(host, { targetTabId: active().id, agentKey: key, terminalId: "a", direction: "left" });
    closeTabPane(active().id, "a");
    ctrl.handleShellChange();
    await ctrl.syncHost(host, { forcePull: true });
    assert.deepEqual(leaves().map(({ content }) => content.kind === "agent" && content.agentKey), [`${host}/hc:b`, `${host}/hc:c`]);
    assert.equal(written.length, 2);
    assert.equal(ctrl.getSlotSnapshot(host)?.dirty, false);
  } finally { ctrl.reset(); }
});

test("pending placements do not reopen a closed terminal and doc refresh preserves a local file sibling", async () => {
  const { ctrl } = controller(async () => ({ value: doc("a"), version: 1 }));
  try {
    await ctrl.syncHost(host);
    registerPendingTabPlacement(host, { terminalId: "a", agentKey: key });
    splitTabPane(active().id, null, "right", file("survivor"));
    closeTabPane(active().id, "a");
    await ctrl.syncHost(host, { forcePull: true });
    assert.equal(leaves().length, 1);
    assert.equal(leaves()[0]!.content.kind, "file");
  } finally { ctrl.reset(); }
});

test("an alias resolved by a sibling agent keeps the same editor when clicked again", () => {
  const other = `${host}/hc:b`;
  openFileTab(other, "sub/file", "file", { absPath: `${workspace}/sub/file` });
  const keep = active().id;
  openFileTab(key, "file", "file", { absPath: `${workspace}/file` });
  updateResolvedFilePanePath(key, "file", "sub/file", workspace);
  openFileTab(key, "./file", "file", { absPath: `${workspace}/file` });
  assert.equal(leaves().length, 1);
  assert.equal(active().id, keep);
  const c = leaves()[0]!.content;
  assert.equal(c.kind === "file" && c.absPath, `${workspace}/sub/file`);
});

test("user close wins when an optimistic terminal creation completes late", async () => {
  const pending = `${host}/pending:create`;
  const { ctrl } = controller(async () => ({ value: doc("a"), version: 1 }));
  try {
    await ctrl.syncHost(host);
    closeTab(active().id);
    openAgentTab(pending);
    closeTab(active().id);
    registerPendingTabPlacement(host, { terminalId: "a", agentKey: key });
    replaceAgentTabInPlace(pending, key);
    await ctrl.syncHost(host, { forcePull: true });
    assert.deepEqual(state().tabs, []);
  } finally { ctrl.reset(); }
});
