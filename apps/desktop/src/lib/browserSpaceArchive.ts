import type { BrowserSpace, BrowserSpacesState, BrowserSpaceTab } from "./browserSpaceModel";

/** One native panel budget of newly closed pages. Imported legacy pages do not
 * use this budget: never discard someone's existing work during migration. */
export const WORKBENCH_RECENT_LIMIT = 24;

export function isWorkbenchPanel(id: string): boolean {
  // openWebTab uses w:; hand-created spaces and their subpages use w-.
  return typeof id === "string" && id.startsWith("w:") && id.length > 2;
}

export function isTemporaryWebSpace(space: BrowserSpace): boolean {
  const tab = space.tabs[0];
  return space.kind === "user" && space.ownership === "user" && space.tabs.length === 1 &&
    !!tab && !tab.pinned && tab.openedBy !== "agent" && isWorkbenchPanel(tab.id) &&
    space.activeTabId === tab.id && space.lifetime !== "retained" && space.id !== "default";
}

/** A space that grew beyond the original workbench page now belongs to its
 * user. Closing its second page must not make it disposable again. */
export function retainExpandedSpaces(next: BrowserSpacesState): BrowserSpacesState {
  const expanded = (space: BrowserSpace) => space.kind === "user" && space.lifetime !== "retained" &&
    space.tabs.some(tab => isWorkbenchPanel(tab.id)) && !isTemporaryWebSpace(space);
  if (!next.spaces.some(expanded)) return next;
  return { ...next, spaces: next.spaces.map(sp => expanded(sp) ? { ...sp, lifetime: "retained" } : sp) };
}

function lightweight(space: BrowserSpace): BrowserSpace {
  const { id, label, title, url } = space.tabs[0]!;
  return {
    id: space.id, name: space.name, kind: "user", ownership: "user",
    lifetime: space.lifetime === "workbench" ? "workbench" : "legacy",
    activeTabId: id, tabs: [{ id, label: label || "p1", title, url, openedBy: "user" }],
  };
}

function bounded(recent: BrowserSpace[]): BrowserSpace[] {
  let count = 0;
  return recent.filter(space => space.lifetime === "legacy" || ++count <= WORKBENCH_RECENT_LIMIT);
}

export function hydrateRecent(
  raw: unknown, active: BrowserSpace[],
  sanitize: (input: unknown, index: number) => BrowserSpaceTab | null,
  deleted: (id: string) => boolean,
): BrowserSpace[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set(active.map(s => s.id));
  const recent: BrowserSpace[] = [];
  for (const row of raw) {
    if (typeof row?.id !== "string" || !row.id.trim() || ids.has(row.id) || deleted(row.id) ||
        !Array.isArray(row.tabs) || row.tabs.length !== 1 || row.kind !== "user") continue;
    const tab = sanitize(row.tabs[0], 0);
    if (!tab) continue;
    const candidate: BrowserSpace = {
      ...row, name: typeof row.name === "string" && row.name.trim() ? row.name : tab.title, tabs: [tab],
    };
    if (!isTemporaryWebSpace(candidate)) continue;
    ids.add(row.id);
    recent.push(lightweight(candidate));
  }
  return bounded(recent);
}

/** Only the exact page that was observed closing is eligible. Another page at
 * the same URL is unrelated, and an unconfirmed candidate stays live. */
export function archiveWorkspaces(
  state: BrowserSpacesState, closing: ReadonlySet<string>, pinned: ReadonlySet<string>,
): { state: BrowserSpacesState; retired: BrowserSpace[] } {
  const retained: BrowserSpace[] = [];
  const retired: BrowserSpace[] = [];
  let changed = false;
  for (const sp of state.spaces) {
    if (!isTemporaryWebSpace(sp)) retained.push(sp);
    else if (pinned.has(sp.activeTabId)) {
      changed = true;
      retained.push({ ...sp, lifetime: "retained" });
    } else if (closing.has(sp.activeTabId)) {
      changed = true;
      retired.push(lightweight(sp));
    } else retained.push(sp);
  }
  if (!changed) return { state, retired };
  const ids = new Set(retired.map(s => s.id));
  const recent = bounded([...retired, ...(state.recent ?? []).filter(sp => !ids.has(sp.id))]);
  const activeSpaceId = ids.has(state.activeSpaceId) ? retained[0]?.id ?? "" : state.activeSpaceId;
  return { state: { ...state, spaces: retained, activeSpaceId, recent }, retired };
}

export function restoreWebSpace(state: BrowserSpacesState, id: string): BrowserSpacesState {
  const archived = state.recent?.find(s => s.id === id);
  if (!archived || state.spaces.some(sp => sp.id === id)) return state;
  // Never reuse a retired native identifier. An old asynchronous open/close or
  // capture may still be in flight, even after a same-tick restore.
  const unique = globalThis.crypto?.randomUUID?.().replaceAll("-", "") ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
  const panel = "w:" + unique.slice(0, 30); // Tauri browser labels allow at most 32 chars including "w:".
  const space = { ...archived, activeTabId: panel, tabs: [{ ...archived.tabs[0]!, id: panel }] };
  return {
    ...state, activeSpaceId: id, spaces: [...state.spaces, space],
    recent: state.recent!.filter(s => s.id !== id),
  };
}
type Location = { space: BrowserSpace; active: boolean };

function locations(snapshot?: BrowserSpacesState) {
  const map = new Map<string, Location>();
  for (const space of snapshot?.spaces ?? []) map.set(space.id, { space, active: true });
  for (const space of snapshot?.recent ?? []) map.set(space.id, { space, active: false });
  return map;
}

function sameLocation(a: Location | undefined, b: Location | undefined) {
  return a?.active === b?.active && a?.space.activeTabId === b?.space.activeTabId &&
    a?.space.lifetime === b?.space.lifetime && a?.space.tabs.length === b?.space.tabs.length;
}

/** Apply other windows' lifecycle changes by identity, not by URL. Do not
 * replace local navigation, previews or live references with a stale mirror. */
export function mergeSharedTimeline(
  local: BrowserSpacesState, observed: BrowserSpacesState | undefined, other: BrowserSpacesState,
  inUse: (space: BrowserSpace) => boolean,
): BrowserSpacesState {
  const here = locations(local);
  const before = locations(observed);
  const after = locations(other);
  const changed = new Set<string>();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(id);
    const incoming = after.get(id);
    if (sameLocation(previous, incoming)) continue;
    const current = here.get(id);
    if (current && (current.space.kind !== "user" || inUse(current.space))) continue;
    if (!sameLocation(current, previous)) continue;
    changed.add(id);
  }
  const bookmarks = observed && JSON.stringify(local.bookmarks) === JSON.stringify(observed.bookmarks) &&
    JSON.stringify(other.bookmarks) !== JSON.stringify(observed.bookmarks) ? other.bookmarks : local.bookmarks;
  if (!changed.size) return bookmarks === local.bookmarks ? local : { ...local, bookmarks };
  const spaces = [...local.spaces.filter(s => !changed.has(s.id)), ...other.spaces.filter(s => changed.has(s.id))];
  const recent = bounded([
    ...(other.recent ?? []).filter(s => changed.has(s.id)),
    ...(local.recent ?? []).filter(s => !changed.has(s.id)),
  ]);
  const activeSpaceId = spaces.some(s => s.id === local.activeSpaceId) ? local.activeSpaceId : spaces[0]?.id ?? "";
  return { ...local, spaces, activeSpaceId, recent, bookmarks };
}
