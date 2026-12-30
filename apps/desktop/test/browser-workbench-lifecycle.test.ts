import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import * as spaces from "../src/lib/browserSpaces.ts";
import { native } from "../src/lib/native.ts";
import {
  closeTab, closeTabPane, openNativeBrowserSpaceTab, openWebTab, shellStore, tabLeaves, type WebTab,
} from "../src/shell/shellStore.ts";
import { hydrateWorkspaceState, resetWorkspacePersistForTest, WORKSPACE_STATE_KEY } from "../src/lib/workspacePersist.ts";
import { clearDeletionTombstonesForTest } from "../src/lib/deletionTombstones.ts";

class MemoryStorage {
  entries = new Map<string, string>();
  get length() { return this.entries.size; }
  key(index: number) { return Array.from(this.entries.keys())[index] ?? null; }
  getItem(key: string) { return this.entries.get(key) ?? null; }
  setItem(key: string, value: string) { this.entries.set(key, String(value)); }
  removeItem(key: string) { this.entries.delete(key); }
  clear() { this.entries.clear(); }
}
const storage = new MemoryStorage();
const browserKey = "hp-browser-spaces-v1";
const url = "https://example.test/reference";
const read = spaces.browserSpacesStore.get;
const shell = shellStore.get;
const closed: string[] = [];
const hidden: string[] = [];
const snapshots: string[][] = [];
const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const original = {
  browserClose: native.browserClose, browserSetVisible: native.browserSetVisible,
  browserSyncSpaces: native.browserSyncSpaces, available: native.available,
};
let dispose: (() => void) | undefined;

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  storage.clear();
  clearDeletionTombstonesForTest();
  resetWorkspacePersistForTest();
  shellStore.set({ tabs: [], active: null, selectedSpace: null, assistantInlineBrowser: null, activeBySpace: {}, navHistoryBySpace: {} });
  spaces.flushBrowserSpacesPersistNow();
  spaces.browserSpacesStore.set({ spaces: [], recent: [], activeSpaceId: "", bookmarks: [] });
  Object.assign(native, {
    available: () => true,
    browserClose: async (id: string) => { closed.push(id); },
    browserSetVisible: async (id: string, visible: boolean) => { if (!visible) hidden.push(id); },
    browserSyncSpaces: async (rows: Array<{id: string}>) => { snapshots.push(rows.map(row => row.id)); },
  });
  closed.length = hidden.length = snapshots.length = 0;
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  spaces.flushBrowserSpacesPersistNow();
  resetWorkspacePersistForTest();
  Object.assign(native, original);
  if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

function legacy(n: number): spaces.BrowserSpace {
  const id = "w:old-" + n;
  return {
    id: "bs-old-" + n, kind: "user", ownership: "user", name: "资料 " + n, activeTabId: id,
    tabs: [{ id, label: "p1", url: url + "/" + n, title: "文档 " + n, openedBy: "user" }],
  };
}
function open(title: string, spaceKey?: string): WebTab {
  openWebTab(url, title, { spaceKey });
  const tab = shell().tabs.at(-1);
  assert.ok(tab?.kind === "web" && tab.browserSpaceId && tab.webId);
  return tab;
}
function recent() { return read().recent ?? []; }

test("explicit last workbench close releases its native page and archives only lightweight metadata, even during coalescing", async () => {
  const first = open("同网址甲");
  const second = open("同网址乙");
  spaces.updateBrowserSpacePreview(first.webId!, "data:image/jpeg;base64,preview");
  spaces.updateBrowserTab(first.webId!, { url: url + "/next", title: "跳转后的页面" });
  const bookmarks = read().bookmarks;
  closeTab(first.id);
  assert.deepEqual(closed, [first.webId]);
  assert.deepEqual(read().spaces.map(s => s.id), [second.browserSpaceId]);
  assert.deepEqual(snapshots.at(-1), [second.browserSpaceId]);
  assert.equal(recent()[0]?.tabs[0]?.url, url + "/next");
  assert.equal(recent()[0]?.tabs[0]?.title, "跳转后的页面");
  assert.ok(!JSON.stringify(recent()).includes("preview"));
  assert.equal(read().bookmarks, bookmarks);
  assert.deepEqual(JSON.parse(storage.getItem(browserKey)!).recent, recent());
  const { isStillReferenced } = await import("../src/shell/browserSpaceLifecycle.ts");
  assert.equal(isStillReferenced(first.webId!), false);
  const restored = spaces.restoreRecentBrowserSpace(first.browserSpaceId!);
  assert.ok(restored);
  assert.notEqual(restored.activeTabId, first.webId, "a delayed close must not hit the restored WK panel");
  assert.equal(isStillReferenced(restored.activeTabId), true);
  assert.equal(isStillReferenced(first.webId!), false);
  assert.equal(recent().length, 0);
  openNativeBrowserSpaceTab(restored.id, restored.tabs[0]!.url, restored.name, { webId: restored.activeTabId });
  assert.ok(JSON.parse(storage.getItem(browserKey)!).spaces.some((s: spaces.BrowserSpace) => s.id === restored.id));
  closeTab(shell().active!);
  assert.deepEqual(closed, [first.webId, restored.activeTabId]);
  spaces.forgetRecentBrowserSpace(restored.id);
  assert.equal(spaces.restoreRecentBrowserSpace(restored.id), undefined);
  assert.equal(read().bookmarks, bookmarks);
  assert.equal(read().spaces.length, 1);
});

test("another workbench, split, inline or pin reference prevents premature release; hiding is not an explicit close", async () => {
  const first = open("工作台", "host\0A");
  openNativeBrowserSpaceTab(first.browserSpaceId!, url, "另一处", { webId: first.webId, spaceKey: "host\0B" });
  const other = shell().tabs.at(-1)!;
  assert.notEqual(first.id, other.id);
  closeTab(first.id);
  assert.deepEqual(closed, []);
  assert.deepEqual(hidden, []);
  assert.equal(read().spaces.length, 1);
  assert.equal(JSON.parse(storage.getItem("herdr-pocket-shell")!).tabs.length, 1);
  const second = open("右侧", "host\0A");
  openNativeBrowserSpaceTab(first.browserSpaceId!, url, "另一处", { webId: first.webId, spaceKey: "host\0A", splitBesideActive: true });
  const left = shell().tabs.find(t => t.id === second.id)!;
  const web = tabLeaves(left).find(l => l.content.kind === "web" && l.content.browserSpaceId === first.browserSpaceId)!;
  closeTab(other.id);
  assert.deepEqual(closed, []);
  assert.equal(JSON.parse(storage.getItem("herdr-pocket-shell")!).tabs.length, 1);
  closeTabPane(left.id, web.id);
  assert.deepEqual(closed, [first.webId]);
  shellStore.set({ assistantInlineBrowser: { kind: "native-browser", browserSpaceId: second.browserSpaceId!, webId: second.webId!, url, title: "内联" } });
  closeTab(second.id);
  shellStore.set({ assistantInlineBrowser: null });
  assert.deepEqual(closed, [first.webId]);
  assert.ok(read().spaces.some(sp => sp.id === second.browserSpaceId));
  const pin = open("固定");
  shellStore.set({ tabs: [{ ...pin, globalPinned: true }] });
  closeTab(pin.id);
  assert.deepEqual(closed, [first.webId]);
  assert.ok(read().spaces.some(sp => sp.id === pin.browserSpaceId));
});

test("hydration is the only legacy-orphan sweep: live split/inline/peer, manual, pinned, expanded and AI pages remain", async () => {
  const { installBrowserSpaceLifecycle } = await import("../src/shell/browserSpaceLifecycle.ts");
  const alive = legacy(0), inline = legacy(1), peer = legacy(2), old = legacy(3);
  const pinned = legacy(4); pinned.tabs[0]!.pinned = true;
  const ai = legacy(5); ai.kind = "ai"; ai.ownership = "agentWorking";
  const multi = legacy(6); multi.tabs.push(...legacy(7).tabs);
  const kept = legacy(8); kept.lifetime = "retained";
  const manual = spaces.createUserBrowserSpace("手工命名空间", url);
  const all = [alive, inline, peer, old, pinned, ai, multi, kept, manual];
  spaces.browserSpacesStore.set({ spaces: all, activeSpaceId: alive.id });
  storage.setItem("hp-browser-window-v1:peer", JSON.stringify(["space:" + peer.id]));
  shellStore.set({ assistantInlineBrowser: {
    kind: "native-browser", browserSpaceId: inline.id, webId: inline.activeTabId, url, title: "内联",
  } });
  const tab = { id: alive.activeTabId, kind: "web", browserSpaceId: alive.id, webId: alive.activeTabId, url, title: alive.name };
  storage.setItem(WORKSPACE_STATE_KEY, JSON.stringify({ shellState: { tabs: [tab], active: tab.id } }));
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves, async () => new Set([old.activeTabId]));
  assert.equal(read().spaces.length, all.length);
  assert.equal(closed.length, 0);
  await hydrateWorkspaceState();
  assert.equal(shell().tabs[0]?.id, alive.activeTabId);
  assert.deepEqual(closed, [old.activeTabId]);
  assert.deepEqual(recent().map(s => s.id), [old.id]);
  assert.deepEqual(read().spaces.map(s => s.id), all.filter(s => s.id !== old.id).map(s => s.id));
  dispose();
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves);
  assert.equal(closed.length, 1, "remount must not duplicate cleanup or falsely close a live view");
  closeTab(tab.id);
  assert.deepEqual(closed, [old.activeTabId, alive.activeTabId]);
  assert.deepEqual(recent().map(s => s.id), [alive.id, old.id]);
});

test("all legacy w: pages survive bounded new recents, reload and one-by-one restore", async () => {
  const { installBrowserSpaceLifecycle } = await import("../src/shell/browserSpaceLifecycle.ts");
  const { WORKBENCH_RECENT_LIMIT } = await import("../src/lib/browserSpaceArchive.ts");
  const old = Array.from({ length: 45 }, (_, i) => legacy(i));
  spaces.browserSpacesStore.set({ spaces: old, activeSpaceId: old[0]!.id });
  await hydrateWorkspaceState();
  let calls = 0;
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves, async () => { calls++; return new Set(); });
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(read().spaces.length, 0);
  assert.equal(recent().length, old.length);
  assert.deepEqual(closed, [], "cold start has no native panels to close");
  assert.deepEqual(snapshots.at(-1), []);
  const fresh: string[] = [];
  for (let i = 0; i < WORKBENCH_RECENT_LIMIT * 2; i++) {
    const tab = open("重复 URL " + i);
    fresh.unshift(tab.browserSpaceId!);
    closeTab(tab.id);
  }
  assert.equal(read().spaces.length, 0);
  const ids = recent().map(s => s.id);
  assert.deepEqual(ids.slice(0, WORKBENCH_RECENT_LIMIT), fresh.slice(0, WORKBENCH_RECENT_LIMIT));
  assert.equal(ids.length, old.length + WORKBENCH_RECENT_LIMIT);
  const disk = JSON.parse(storage.getItem(browserKey)!);
  assert.deepEqual(disk.spaces, []);
  disk.recent[0].previewDataUrl = "data:image/jpeg;base64,legacy";
  disk.recent.push(disk.recent[0], null, { kind: "ai", id: "ignored" });
  storage.setItem(browserKey, JSON.stringify(disk));
  const reloaded = await import("../src/lib/browserSpaces.ts?browser-recent-reload");
  const after = reloaded.browserSpacesStore.get() as spaces.BrowserSpacesState;
  assert.equal(after.spaces.length, 0);
  assert.deepEqual(after.recent?.map(s => s.id), ids);
  assert.ok(!JSON.stringify(after.recent).includes("previewDataUrl"));
  for (const original of old) {
    const restored = reloaded.restoreRecentBrowserSpace(original.id);
    assert.equal(restored?.tabs[0]?.url, original.tabs[0]!.url);
    assert.notEqual(restored?.activeTabId, original.activeTabId);
    assert.equal(reloaded.restoreRecentBrowserSpace(original.id), undefined);
  }
  assert.equal(reloaded.browserSpacesStore.get().recent?.length, WORKBENCH_RECENT_LIMIT);
});

test("closing a shared page never closes a peer's WebView and pinning or expanding promotes a page permanently", async () => {
  const { installBrowserSpaceLifecycle } = await import("../src/shell/browserSpaceLifecycle.ts");
  await hydrateWorkspaceState();
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves);
  const a = open("共享");
  const lease = [...storage.entries].find(([key]) => key.startsWith("hp-browser-window-v1:"))!;
  assert.ok(lease && !lease[1].includes(url), "cross-window reference metadata must not include page content");
  storage.setItem("hp-browser-window-v1:second", lease[1]);
  closeTab(a.id);
  assert.deepEqual(closed, []);
  assert.deepEqual(hidden, []);
  assert.equal(read().spaces[0]!.id, a.browserSpaceId);
  storage.removeItem("hp-browser-window-v1:second");
  const b = open("已扩展");
  const added = spaces.openBrowserTab(b.browserSpaceId!, url + "/sub", "新页");
  spaces.closeBrowserTab(b.browserSpaceId!, added);
  assert.deepEqual(closed, [added]);
  closeTab(b.id);
  assert.deepEqual(closed, [added]);
  assert.deepEqual(hidden, [b.webId]);
  assert.equal(read().spaces.find(sp => sp.id === b.browserSpaceId)?.lifetime, "retained");
  const c = open("固定过");
  shellStore.set({ tabs: [{ ...c, globalPinned: true }] });
  closeTab(c.id);
  assert.equal(read().spaces.find(sp => sp.id === c.browserSpaceId)?.lifetime, "retained");
  assert.deepEqual(recent(), []);
});

test("view teardown or a direct space deletion never creates a fake recoverable close", async () => {
  const { installBrowserSpaceLifecycle } = await import("../src/shell/browserSpaceLifecycle.ts");
  const a = open("原页");
  const cancel = installBrowserSpaceLifecycle(shellStore, tabLeaves);
  cancel();
  await hydrateWorkspaceState();
  assert.deepEqual(closed, []);
  assert.deepEqual(recent(), []);
  spaces.deleteBrowserSpace(a.browserSpaceId!);
  closeTab(a.id);
  assert.deepEqual(closed, [a.webId]);
  assert.deepEqual(read().spaces, []);
  assert.deepEqual(recent(), []);
  assert.equal(spaces.restoreRecentBrowserSpace(a.browserSpaceId!), undefined);
});

test("two windows reconcile a final close, a restore, and a forget without a stale unrelated write reviving old entries", async () => {
  const { browserSpaceSnapshot } = await import("../src/lib/browserSpaceSnapshot.ts");
  const { archiveWorkspaces, restoreWebSpace } = await import("../src/lib/browserSpaceArchive.ts");
  const initial = { spaces: [legacy(200)], activeSpaceId: legacy(200).id, recent: [], bookmarks: [] };
  storage.setItem(browserKey, JSON.stringify(initial));
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const events = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: events });
  try {
    const a = browserSpaceSnapshot(browserKey);
    const b = browserSpaceSnapshot(browserKey);
    let first = a.load()!;
    let second = b.load()!;
    const unA = a.watch(() => false, () => { first = a.merge(first); });
    const unB = b.watch(() => false, () => { second = b.merge(second); });
    second = b.write(archiveWorkspaces(second, new Set([initial.spaces[0]!.activeTabId]), new Set()).state);
    assert.equal(second.recent?.length, 1);
    first = a.write({ ...first, spaces: [...first.spaces, legacy(201)] });
    assert.deepEqual(first.spaces.map(s => s.id), [legacy(201).id]);
    assert.equal(first.recent?.length, 1, "a pending write ahead of the storage event must not erase the peer archive");
    const notify = () => events.dispatchEvent(Object.assign(new Event("storage"), { key: browserKey, newValue: storage.getItem(browserKey) }));
    notify();
    assert.equal(second.spaces[0]?.id, legacy(201).id);
    second = b.write(restoreWebSpace(second, legacy(200).id));
    notify();
    assert.equal(first.recent?.length, 0);
    assert.deepEqual(first.spaces.map(s => s.activeTabId), second.spaces.map(s => s.activeTabId));
    const currentId = second.spaces.find(s => s.id === legacy(200).id)!.activeTabId;
    second = b.write(archiveWorkspaces(second, new Set([currentId]), new Set()).state);
    notify();
    assert.equal(first.recent?.length, 1);
    second = b.write({ ...second, recent: [] });
    notify();
    assert.deepEqual(first.recent, []);
    unA(); unB();
  } finally {
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("late native opens are retired only for known closed workbench ids and an old live page is not swept on remount", async () => {
  const { installBrowserSpaceLifecycle, isStillReferenced } = await import("../src/shell/browserSpaceLifecycle.ts");
  assert.equal(isStillReferenced("w:unrelated-preview"), true);
  assert.equal(isStillReferenced("w-manual-panel"), true);
  const active = legacy(300);
  spaces.browserSpacesStore.set({ spaces: [active], activeSpaceId: active.id });
  shellStore.set({ tabs: [{ id: active.activeTabId, kind: "web", browserSpaceId: active.id, url, title: active.name }] });
  await hydrateWorkspaceState();
  const unmount = installBrowserSpaceLifecycle(shellStore, tabLeaves);
  unmount();
  shellStore.set({ tabs: [] }); // no explicit close event
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves);
  assert.equal(read().spaces.length, 1);
  assert.deepEqual(recent(), []);
  assert.deepEqual(closed, []);
});

test("one startup inventory frees only still-orphaned mounted pages; uncertain native state never triggers blind closes", async () => {
  const { installBrowserSpaceLifecycle } = await import("../src/shell/browserSpaceLifecycle.ts");
  const old = [legacy(401), legacy(402), legacy(403), legacy(404)];
  spaces.browserSpacesStore.set({ spaces: old, activeSpaceId: old[0]!.id });
  await hydrateWorkspaceState();
  const inventory = Promise.withResolvers<Set<string>>();
  let reads = 0;
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves, () => { reads++; return inventory.promise; });
  assert.equal(reads, 1);
  assert.equal(recent().length, old.length);
  assert.deepEqual(closed, []);
  storage.setItem("hp-browser-window-v1:peer", JSON.stringify(["space:" + old[1]!.id]));
  const revived = spaces.restoreRecentBrowserSpace(old[2]!.id)!;
  openNativeBrowserSpaceTab(revived.id, revived.tabs[0]!.url, revived.name, { webId: revived.activeTabId });
  inventory.resolve(new Set(old.slice(0, 3).map(s => s.activeTabId)));
  await inventory.promise;
  assert.deepEqual(closed, [old[0]!.activeTabId]);
  assert.equal(reads, 1);
  assert.notEqual(revived.activeTabId, old[2]!.activeTabId);
  dispose();
  resetWorkspacePersistForTest();
  const more = [legacy(405), legacy(406)];
  spaces.browserSpacesStore.set({ spaces: more, recent: [], activeSpaceId: more[0]!.id });
  await hydrateWorkspaceState();
  dispose = installBrowserSpaceLifecycle(shellStore, tabLeaves, async () => { throw Error("inventory unavailable"); });
  await Promise.resolve();
  assert.deepEqual(closed, [old[0]!.activeTabId]);
});
