import { archiveClosedBrowserPages, browserSpacesStore, watchBrowserSpaceSnapshots } from "../lib/browserSpaces";
import { browserPanelIds } from "../lib/bridge";
import { isTemporaryWebSpace, isWorkbenchPanel, WORKBENCH_RECENT_LIMIT } from "../lib/browserSpaceArchive";
import { native } from "../lib/native";
import { onWorkspaceHydrated } from "../lib/workspacePersist";
import type { ShellState, ShellTab } from "../lib/workspaceModel";
import type { SplitLeafNode } from "./splitTree";

type ListLeaves = (tab: ShellTab) => SplitLeafNode[];
type StateReader = { get(): ShellState; subscribe(callback: () => void): () => void };

/** Record only native identifiers, not titles, URLs or workspace contents. A
 * second window must not lose its still-open page when this one closes it. */
const OWNER_PREFIX = "hp-browser-window-v1:";
type Ref = { webId: string; browserSpaceId?: string };
const owner = OWNER_PREFIX + (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2));
let here: Set<string> | undefined;
const sweptWorkspaces = new WeakSet<object>();
// A restored entry leaves recents and gets a fresh native id. Keep the prior
// id through the native in-flight budget so its delayed open can be retired.
const retired = new Set<string>();

function refsIn(state: ShellState, list: ListLeaves): Set<string> {
  const ids = new Set<string>();
  const add = (value: Ref) => {
    ids.add("page:" + value.webId);
    if (value.browserSpaceId) ids.add("space:" + value.browserSpaceId);
  };
  for (const tab of state.tabs) {
    for (const { content } of list(tab)) if (content.kind === "web") add(content);
  }
  if (state.assistantInlineBrowser?.kind === "native-browser") add(state.assistantInlineBrowser);
  return ids;
}

function addPeerRefs(into: Set<string>) {
  try {
    if (typeof localStorage === "undefined") return typeof window === "undefined";
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(OWNER_PREFIX) || key === owner) continue;
      const ids = JSON.parse(localStorage.getItem(key) ?? "null");
      if (ids === null) continue;
      if (!Array.isArray(ids)) return false;
      for (const id of ids) if (typeof id === "string") into.add(id);
    }
    return true;
  } catch { return false; }
}

function referenced(ids: Set<string>, ref: Ref) {
  return ids.has("page:" + ref.webId) || Boolean(ref.browserSpaceId && ids.has("space:" + ref.browserSpaceId));
}

/** Late browserOpen completion guard. Only workbench-owned ids can be retired
 * here; other surfaces (file previews, AI, hand-created pages) manage themselves. */
export function isStillReferenced(webId: string): boolean {
  if (!isWorkbenchPanel(webId)) return true;
  const state = browserSpacesStore.get();
  if (!retired.has(webId) && !state.recent?.some(sp => sp.activeTabId === webId)) return true;
  if (state.spaces.some(sp => sp.tabs.some(tab => tab.id === webId))) return true;
  const refs = new Set(here);
  return !addPeerRefs(refs) || refs.has("page:" + webId);
}

function retire(closing: Set<string>, pinned: Set<string>) {
  if (!closing.size && !pinned.size) return;
  for (const sp of archiveClosedBrowserPages(closing, pinned)) {
    retired.add(sp.activeTabId);
    if (retired.size > WORKBENCH_RECENT_LIMIT) retired.delete(retired.values().next().value!);
    if (!isStillReferenced(sp.activeTabId)) void native.browserClose(sp.activeTabId).catch(() => undefined);
  }
}

/** Called only by explicit tab, pane and workspace closes, after the shell
 * transition. Return live page ids to suppress close markers for shared views. */
export function finishClosedBrowserLeaves(leaves: SplitLeafNode[], next: ShellState, list: ListLeaves) {
  if (!leaves.some(l => l.content.kind === "web")) return;
  const refs = refsIn(next, list);
  const peersKnown = addPeerRefs(refs);
  const keep = new Set<string>();
  const closing = new Set<string>();
  const pinned = new Set<string>();
  const hidden = new Set<string>();
  for (const { content } of leaves) {
    if (content.kind !== "web") continue;
    const { webId, browserSpaceId } = content;
    const space = browserSpacesStore.get().spaces.find(s => browserSpaceId ? s.id === browserSpaceId : s.tabs.some(t => t.id === webId));
    if (content.globalPinned && space) pinned.add(space.activeTabId);
    if (!peersKnown || referenced(refs, content) || (space && referenced(refs, { browserSpaceId: space.id, webId: space.activeTabId }))) {
      keep.add(webId);
    } else if (!space) {
      // Explicit space deletion already retired all its panels.
      if (!browserSpaceId) void native.browserClose(webId).catch(() => undefined);
    } else if (isTemporaryWebSpace(space) && !content.globalPinned) {
      closing.add(space.activeTabId);
    } else {
      hidden.add(space.activeTabId);
    }
  }
  for (const id of hidden) void native.browserSetVisible(id, false).catch(() => undefined);
  retire(closing, pinned);
  return keep;
}

/** Mounting, unmounting, switching tabs or hiding the document never implies a
 * close. Startup only migrates existing unowned old-style single workbench pages. */
export function installBrowserSpaceLifecycle(
  store: StateReader, list: ListLeaves, mountedPanels: () => Promise<Set<string>> = browserPanelIds,
): () => void {
  let tabs: ShellState["tabs"] | undefined;
  let inline: ShellState["assistantInlineBrowser"] | undefined;
  let published = "";
  function unpublish() {
    published = "";
    try { localStorage.removeItem(owner); } catch { /* storage unavailable */ }
  }
  function update() {
    const state = store.get();
    if (tabs === state.tabs && inline === state.assistantInlineBrowser) return;
    tabs = state.tabs;
    inline = state.assistantInlineBrowser;
    here = refsIn(state, list);
    const ids = here.size ? JSON.stringify([...here]) : "";
    if (published === ids) return;
    if (!ids) return unpublish();
    try {
      localStorage.setItem(owner, ids);
      published = ids;
    } catch { /* private window */ }
  }
  function resume() { tabs = undefined; update(); }
  update();
  const stop = store.subscribe(update);
  const stopWatching = watchBrowserSpaceSnapshots(space => Boolean(here && referenced(here, {
    browserSpaceId: space.id, webId: space.activeTabId,
  })));
  const unsubscribe = onWorkspaceHydrated(lifetime => {
    if (sweptWorkspaces.has(lifetime)) return;
    sweptWorkspaces.add(lifetime);
    const refs = refsIn(store.get(), list);
    if (!addPeerRefs(refs)) return;
    const closing = new Set<string>();
    for (const sp of browserSpacesStore.get().spaces) {
      if (sp.lifetime || !isTemporaryWebSpace(sp)) continue;
      if (!referenced(refs, { browserSpaceId: sp.id, webId: sp.activeTabId })) closing.add(sp.activeTabId);
    }
    if (!closing.size) return;
    const candidates = archiveClosedBrowserPages(closing, new Set());
    if (!candidates.length) return;
    // A cold launch has no panels. Do one inventory, not N no-op close RPCs.
    void mountedPanels().then(mounted => {
      if (!here || !mounted.size) return;
      const current = new Set(here);
      if (!addPeerRefs(current)) return;
      for (const sp of candidates) {
        if (!mounted.has(sp.activeTabId) || referenced(current, { webId: sp.activeTabId, browserSpaceId: sp.id })) continue;
        if (!isStillReferenced(sp.activeTabId)) void native.browserClose(sp.activeTabId).catch(() => undefined);
      }
    }).catch(() => { /* Unknown native activity: do not guess or close panels. */ });
  });
  function onPageHide(event: PageTransitionEvent) {
    if (!event.persisted) unpublish(); // A suspended window still owns its pages.
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", resume);
  }
  return () => {
    unsubscribe();
    stop();
    stopWatching();
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", resume);
    }
    unpublish();
    here = undefined;
  };
}
