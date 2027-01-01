import {
  isBrowserSpaceDeleted,
  isBrowserSpaceIdDeleted,
  isSpaceDeleted,
  isSpaceKeyDeleted,
  type ShellCausalOp,
} from "../lib/deletionTombstones";
import type { ShellState, ShellTab } from "../lib/workspaceModel";
import { listLeaves, removeSplitLeaf, updateLeafContent, type PaneContent, type SplitLeafNode, type SplitNode } from "./splitTree";

type FilePane = Extract<PaneContent, { kind: "file" }> & { resolvedFrom?: string[] };
type TreeOps = {
  root: (tab: ShellTab) => SplitNode;
  apply: (tab: ShellTab, root: SplitNode, focus?: string, zoom?: string | null) => ShellTab;
};

export interface SameFileMatchOptions {
  existingCwd?: string;
  localHostId?: string | null;
  spaceKey?: string | null;
}

function sameFileHost(
  existingKey: string,
  incomingKey: string,
  opts?: { localHostId?: string | null; existingSpaceKey?: string | null; incomingSpaceKey?: string | null },
): boolean {
  if (existingKey === incomingKey) return true;
  // Workspace selection is presentation state, never proof of file ownership.
  const hostOf = (key: string) => key === "local" ? opts?.localHostId?.trim() : key.split("/", 1)[0];
  const existingHost = hostOf(existingKey);
  return Boolean(existingHost && existingHost === hostOf(incomingKey));
}

/** A persisted resolvedFrom alias must not bypass the host check on open. */
export function sameOpenFile(
  existing: FilePane, key: string, path: string, absolute: string | undefined, opts: SameFileMatchOptions,
): boolean {
  return sameFileHost(existing.agentKey, key, opts) && sameFile(existing, key, path, absolute, opts);
}

/** Lexical only: never use this to authorize a filesystem operation or resolve a symlink. */
export function normalizeFilePath(raw: string): string {
  const path = raw.replace(/\\/g, "/");
  const prefix = path.match(/^(?:[A-Za-z]:\/|~\/|\/\/|\/)/)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of path.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") {
        parts.pop();
        continue;
      }
      if (prefix) continue;
    }
    parts.push(part);
  }
  return prefix.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) + parts.join("/");
}

export function normalizeRelWorkspacePath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

export function matchesDeletedFilePath(
  openPath: string,
  deletedPath: string,
  isDir: boolean,
  agentCwd?: string,
): boolean {
  const del = normalizeRelWorkspacePath(deletedPath);
  if (!del) return false;
  const openNorm = openPath.replace(/\\/g, "/");
  const isAbsLike = /^(\/|~\/|~|[A-Za-z]:[\\/])/.test(openNorm);
  let openRel: string;
  if (isAbsLike) {
    if (!agentCwd) return false;
    const cwdNorm = agentCwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!cwdNorm || !openNorm.startsWith(`${cwdNorm}/`)) return false;
    openRel = normalizeRelWorkspacePath(openNorm.slice(cwdNorm.length + 1));
  } else {
    openRel = normalizeRelWorkspacePath(openNorm);
  }
  if (!openRel) return false;
  if (openRel === del) return true;
  if (isDir && openRel.startsWith(`${del}/`)) return true;
  return false;
}

export function fileAbsPath(path: string, absPath?: string, cwd?: string): string | undefined {
  const explicit = (typeof absPath === "string" && absPath) || path;
  if (/^(?:[A-Za-z]:[\\/]|~[\\/]|[\\/])/.test(explicit)) return normalizeFilePath(explicit);
  return cwd ? normalizeFilePath(`${cwd}/${path}`) : undefined;
}

export function fileAliases(content: FilePane): { resolvedFrom?: string[] } {
  const aliases = content.resolvedFrom;
  return Array.isArray(aliases) && aliases.length ? { resolvedFrom: aliases.filter((x) => typeof x === "string") } : {};
}

export function normalizeFilePane(c: PaneContent, cwd?: string): PaneContent {
  if (c.kind !== "file") return c;
  const absPath = fileAbsPath(c.path, c.absPath, cwd);
  return absPath && absPath !== c.absPath ? { ...c, absPath } : c;
}

export function isResolvedAlias(c: FilePane, key: string, path: string): boolean {
  return fileAliases(c).resolvedFrom?.includes(JSON.stringify([key, normalizeFilePath(path)])) ?? false;
}

export function sameFile(
  c: PaneContent,
  key: string,
  path: string,
  absolute?: string,
  opts?: SameFileMatchOptions,
): boolean {
  if (c.kind !== "file") return false;
  if (isResolvedAlias(c, key, path)) return true;
  const existingAbs = fileAbsPath(c.path, c.absPath, opts?.existingCwd);
  const incomingAbs = absolute || fileAbsPath(path);
  // Two distinct absolute roots holding the same relative filename (e.g. `draft.md`) are NEVER the same file.
  if (existingAbs && incomingAbs && existingAbs !== incomingAbs) {
    return false;
  }
  const target = normalizeFilePath(path);
  if (c.agentKey === key && normalizeFilePath(c.path) === target) {
    return true;
  }
  // Two computers can have identical absolute paths and entirely independent files.
  return Boolean(
    incomingAbs &&
      existingAbs === incomingAbs &&
      sameFileHost(c.agentKey, key, {
        localHostId: opts?.localHostId,
        existingSpaceKey: c.spaceKey,
        incomingSpaceKey: opts?.spaceKey,
      }),
  );
}

/** A tab's identity outlives the first leaf. Never reuse its ID after closing just that leaf. */
export function availableTabId(base: string, tabs: readonly ShellTab[]): string {
  if (!tabs.some((t) => t.id === base || t.mountKey === base)) return base;
  return freeKey(base, new Set(tabs.flatMap((t) => [t.id, t.mountKey ?? t.id])));
}

function freeKey(base: string, used: Set<string>): string {
  let candidate = base;
  for (let n = 1; used.has(candidate); n++) candidate = `${base}~${n}`;
  return candidate;
}

/** Preserve distinct content in old corrupt snapshots; assign fresh identities only to collisions. */
export function uniqueShellTabs(tabs: ShellTab[]): ShellTab[] {
  const ids = new Set<string>();
  const keys = new Set<string>();
  let repaired: ShellTab[] | undefined;
  let reserved: Set<string> | undefined;
  for (const [i, t] of tabs.entries()) {
    let id = t.id;
    let key = t.mountKey ?? id;
    if (ids.has(id) || keys.has(key)) {
      reserved ??= new Set(tabs.flatMap((tab) => [tab.id, tab.mountKey ?? tab.id]));
      if (ids.has(id)) {
        id = freeKey(id, reserved);
        reserved.add(id);
      }
      if (keys.has(key)) key = keys.has(id) ? freeKey(id, reserved) : id;
      reserved.add(key);
      repaired ??= tabs.slice();
      repaired[i] = { ...t, id, mountKey: key };
    }
    ids.add(id);
    keys.add(key);
  }
  return repaired ?? tabs;
}

export function remapShellIds(s: ShellState, tabs: ShellTab[], remap: Map<string, string>): ShellState {
  if (!remap.size) return { ...s, tabs };
  const map = (id: string) => remap.get(id) ?? id;
  return {
    ...s, tabs,
    active: s.active && map(s.active),
    activeBySpace: Object.fromEntries(Object.entries(s.activeBySpace).map(([k, id]) => [k, id && map(id)])),
    navHistoryBySpace: Object.fromEntries(Object.entries(s.navHistoryBySpace ?? {}).map(([k, ids]) => [k, ids.map(map)])),
    peekReturnByTab: Object.fromEntries(Object.entries(s.peekReturnByTab ?? {}).map(([id, key]) => [map(id), key])),
  };
}

/** Keep the already-mounted canonical editor, including its draft. Only remove the resolving alias leaf. */
export function resolveFileInShell(
  state: ShellState, ops: TreeOps, agentKey: string, prevPath: string, resolvedPath: string, cwd?: string,
): ShellState {
  const path = normalizeFilePath(resolvedPath);
  if (!path || path === prevPath) return state;
  const absolute = fileAbsPath(path, undefined, cwd);
  const sources: Array<{ tab: ShellTab; pane: string; file: FilePane }> = [];
  let winner: (typeof sources)[number] | undefined;
  for (const tab of state.tabs) {
    for (const leaf of listLeaves(ops.root(tab))) {
      const file = leaf.content;
      if (file.kind !== "file") continue;
      const entry = { tab, pane: leaf.id, file };
      if (file.agentKey === agentKey && file.path === prevPath) sources.push(entry);
      else if (!winner && sameFile(file, agentKey, path, absolute)) winner = entry;
    }
  }
  if (!sources.length) return state;
  const existing = winner;
  const keep = winner ?? sources[0]!;
  const aliases = new Set(fileAliases(keep.file).resolvedFrom);
  aliases.add(JSON.stringify([agentKey, normalizeFilePath(prevPath)]));
  const retained: FilePane = {
    ...keep.file,
    ...(!existing ? { path, title: path.split("/").at(-1) || path } : {}),
    ...(absolute ? { absPath: absolute } : {}),
    resolvedFrom: [...aliases],
  };
  const remap = new Map<string, string>();
  const focusWinner = sources.some(({ tab, pane }) =>
    state.active === tab.id && (!tab.split || tab.split.focusedPaneId === pane));
  const tabs: ShellTab[] = [];
  for (const tab of state.tabs) {
    const removed = sources.filter((entry) => entry.tab === tab && entry !== keep);
    if (!removed.length && tab !== keep.tab) {
      tabs.push(tab);
      continue;
    }
    let root: SplitNode | null = ops.root(tab);
    for (const { pane } of removed) if (root) root = removeSplitLeaf(root, pane);
    if (!root) {
      remap.set(tab.id, keep.tab.id);
      continue;
    }
    if (tab === keep.tab) root = updateLeafContent(root, keep.pane, () => retained);
    tabs.push(ops.apply(tab, root, tab === keep.tab && focusWinner ? keep.pane : undefined));
  }
  const next = remapShellIds(state, tabs, remap);
  return focusWinner ? { ...next, active: keep.tab.id } : next;
}

/** Drag completion may only change weights on the same tree; never replay stale leaf contents. */
export function applyResizeWeights(current: SplitNode, drag: SplitNode): SplitNode | null {
  if (current.id !== drag.id || current.type !== drag.type) return null;
  if (current.type === "leaf") return { ...current, weight: drag.weight };
  if (drag.type !== "split" || current.axis !== drag.axis || current.children.length !== drag.children.length) return null;
  const children: SplitNode[] = [];
  for (const [index, node] of current.children.entries()) {
    const child = applyResizeWeights(node, drag.children[index]!);
    if (!child) return null;
    children.push(child);
  }
  return { ...current, weight: drag.weight, children };
}

/**
 * Produces stable React keys per leaf content identity so converting `1 pane <-> N panes`
 * or `p0:...` placeholder IDs into synced Herdr block IDs never unmounts running terminals.
 */
export function stableSplitLeafKeys(leaves: readonly SplitLeafNode[]): string[] {
  const seen = new Map<string, number>();
  const used = new Set<string>();
  return leaves.map((leaf) => {
    const c = leaf.content;
    const base =
      c.kind === "agent"
        ? `agent:${c.agentKey}`
        : c.kind === "web"
          ? c.browserSpaceId
            ? `websp:${c.browserSpaceId}`
            : `web:${c.webId}`
          : c.kind === "portal"
            ? `portal:${c.agentKey}`
            : c.kind === "ai-browser"
              ? `aib:${c.hostId}:${c.spaceId}`
              : c.kind === "file"
              ? `file-pane:${leaf.id}`
              : c.kind === "tasks"
                ? `tasks:${c.title}`
                : `diff:${c.deviceId}:${c.cwd}:${c.commit || (c.staged ? "staged" : "work")}:${c.path}`;
    let occ = seen.get(base) ?? 0;
    let key = occ === 0 ? base : `${base}#${occ}`;
    while (used.has(key)) key = `${base}#${++occ}`;
    seen.set(base, occ + 1);
    used.add(key);
    return key;
  });
}

/** Local-only leaves are never serialized by the host; they must not be removed by a later doc pull. */
export function retainLocalPanes(tab: ShellTab, host: string, ops: TreeOps): ShellTab | null {
  let root: SplitNode | null = ops.root(tab);
  const leaves = listLeaves(root);
  if (leaves.every((l) => l.content.kind === "agent" && l.content.agentKey.startsWith(`${host}/hc:`))) return null;
  for (const leaf of leaves) {
    if (root && leaf.content.kind === "agent" && leaf.content.agentKey.startsWith(`${host}/hc:`)) {
      root = removeSplitLeaf(root, leaf.id);
    }
  }
  if (!root) return null;
  const { docHostId, docSpaceId, docSpaceName, docTabId, docTabName, ...local } = ops.apply(tab, root);
  return local;
}

export function closeSpaceLeaves(
  all: ShellTab[], closed: SplitLeafNode[], ops: TreeOps, belongs: (tab: ShellTab, leaf: SplitLeafNode) => boolean,
): ShellTab[] {
  const tabs: ShellTab[] = [];
  for (const tab of all) {
    const before = ops.root(tab);
    let root: SplitNode | null = before;
    for (const leaf of listLeaves(before)) {
      if (!root || !belongs(tab, leaf)) continue;
      root = removeSplitLeaf(root, leaf.id);
      closed.push(leaf);
    }
    if (root) tabs.push(root === before ? tab : ops.apply(tab, root));
  }
  return tabs;
}

/** Prunes all file leaves matching `(key, path, absolute)` from `tab`, returning `null` if empty. */
export function pruneFileFromTab(
  tab: ShellTab,
  key: string,
  path: string,
  absolute: string | undefined,
  ops: TreeOps,
  opts?: { lookupCwd?: (agentKey: string) => string | undefined; localHostId?: string | null; spaceKey?: string | null },
): ShellTab | null {
  const before = ops.root(tab);
  const leaves = listLeaves(before);
  const matching = leaves.filter(
    (l) =>
      l.content.kind === "file" &&
      sameFile(l.content, key, path, absolute, {
        existingCwd: opts?.lookupCwd?.(l.content.agentKey),
        localHostId: opts?.localHostId,
        spaceKey: opts?.spaceKey,
      }),
  );
  if (matching.length === 0) return tab;
  if (matching.length >= leaves.length) return null;
  let root: SplitNode | null = before;
  for (const leaf of matching) {
    if (root) root = removeSplitLeaf(root, leaf.id);
  }
  if (!root) return null;
  const remaining = listLeaves(root);
  const nextFocus =
    tab.split?.focusedPaneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
      ? tab.split.focusedPaneId
      : remaining[0]!.id;
  const nextZoom =
    tab.split?.zoomedPaneId && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
      ? tab.split.zoomedPaneId
      : null;
  return ops.apply(tab, root, nextFocus, nextZoom);
}

/**
 * Collapses duplicate file leaves both inside the same split tab and across tabs so corrupt
 * snapshots, split drags, or `retainLocalPanes` reconciles can never leave duplicate file previews.
 */
export function dedupeFileTabs(
  tabs: ShellTab[],
  ops: TreeOps,
  opts?: { lookupCwd?: (agentKey: string) => string | undefined; localHostId?: string | null },
): { tabs: ShellTab[]; remap: Map<string, string>; removedIds: Set<string> } {
  const seen: Array<{ tabId: string; content: FilePane; absPath?: string; spaceKey?: string | null }> = [];
  const remap = new Map<string, string>();
  const removedIds = new Set<string>();
  let changed = false;
  const nextTabs: ShellTab[] = [];

  for (const tab of tabs) {
    const before = ops.root(tab);
    const leaves = listLeaves(before);
    let root: SplitNode | null = before;
    let tabChanged = false;
    let firstMatchedTabId: string | null = null;

    for (const leaf of leaves) {
      if (leaf.content.kind !== "file") continue;
      const file = leaf.content;
      const cwd = opts?.lookupCwd?.(file.agentKey);
      const absPath = fileAbsPath(file.path, file.absPath, cwd);
      const tabSpace = file.spaceKey ?? (tab.kind !== "agent" ? tab.spaceKey : undefined) ?? null;
      const dup = seen.find((entry) =>
        sameFile(entry.content, file.agentKey, file.path, absPath, {
          existingCwd: opts?.lookupCwd?.(entry.content.agentKey),
          localHostId: opts?.localHostId,
          spaceKey: tabSpace,
        }),
      );
      if (dup) {
        if (root) root = removeSplitLeaf(root, leaf.id);
        tabChanged = true;
        if (!firstMatchedTabId) firstMatchedTabId = dup.tabId;
      } else {
        seen.push({ tabId: tab.id, content: file, absPath, spaceKey: tabSpace });
      }
    }

    if (!tabChanged) {
      nextTabs.push(tab);
      continue;
    }
    changed = true;
    if (!root) {
      removedIds.add(tab.id);
      if (firstMatchedTabId && firstMatchedTabId !== tab.id) remap.set(tab.id, firstMatchedTabId);
      continue;
    }
    const remaining = listLeaves(root);
    const nextFocus =
      tab.split?.focusedPaneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
        ? tab.split.focusedPaneId
        : remaining[0]!.id;
    const nextZoom =
      tab.split?.zoomedPaneId && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
        ? tab.split.zoomedPaneId
        : null;
    nextTabs.push(ops.apply(tab, root, nextFocus, nextZoom));
  }

  return changed ? { tabs: nextTabs, remap, removedIds } : { tabs, remap, removedIds };
}

/** Returns true when a tab or pane content belongs to a tombstoned workspace or browser space. */
export function isPaneContentTombstoned(content: PaneContent, tab?: Pick<ShellTab, "docHostId" | "docSpaceId" | "docSpaceName">): boolean {
  if (tab?.docHostId && isSpaceDeleted(tab.docHostId, tab.docSpaceId, tab.docSpaceName)) return true;
  if (content.kind === "ai-browser") {
    return isBrowserSpaceDeleted(content.hostId, content.spaceId);
  }
  if (content.kind === "web" && content.browserSpaceId) {
    return isBrowserSpaceIdDeleted(content.browserSpaceId);
  }
  if (content.kind !== "agent" && content.spaceKey && isSpaceKeyDeleted(content.spaceKey)) {
    return true;
  }
  return false;
}

/** Prunes tabs/leaves belonging to tombstoned workspace or browser spaces from persisted or synced tabs. */
export function pruneTombstonedShellTabs(
  tabs: ShellTab[],
  ops: TreeOps,
): { tabs: ShellTab[]; removedIds: Set<string> } {
  const removedIds = new Set<string>();
  let changed = false;
  const nextTabs: ShellTab[] = [];

  for (const tab of tabs) {
    if (
      (tab.docHostId && isSpaceDeleted(tab.docHostId, tab.docSpaceId, tab.docSpaceName)) ||
      (tab.kind !== "agent" && tab.spaceKey && isSpaceKeyDeleted(tab.spaceKey))
    ) {
      removedIds.add(tab.id);
      changed = true;
      continue;
    }
    const before = ops.root(tab);
    const leaves = listLeaves(before);
    let root: SplitNode | null = before;
    let tabChanged = false;
    for (const leaf of leaves) {
      if (!isPaneContentTombstoned(leaf.content, tab)) continue;
      if (root) root = removeSplitLeaf(root, leaf.id);
      tabChanged = true;
    }
    if (!tabChanged) {
      nextTabs.push(tab);
      continue;
    }
    changed = true;
    if (!root) {
      removedIds.add(tab.id);
      continue;
    }
    const remaining = listLeaves(root);
    const nextFocus =
      tab.split?.focusedPaneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
        ? tab.split.focusedPaneId
        : remaining[0]!.id;
    const nextZoom =
      tab.split?.zoomedPaneId && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
        ? tab.split.zoomedPaneId
        : null;
    nextTabs.push(ops.apply(tab, root, nextFocus, nextZoom));
  }

  return changed ? { tabs: nextTabs, removedIds } : { tabs, removedIds };
}

/** Cleans persisted `activeBySpace` and `navHistoryBySpace`, dropping tombstoned spaces and remapping deduped tab IDs. */
export function cleanPersistedSpaceMaps(
  rawActiveBySpace: unknown,
  rawNavHistoryBySpace: unknown,
  validTabIds: ReadonlySet<string>,
  remap: ReadonlyMap<string, string>,
  maxNavHistory: number,
): { activeBySpace: Record<string, string | null>; navHistoryBySpace: Record<string, string[]> } {
  const mapId = (id: string) => remap.get(id) ?? id;
  const activeBySpace: Record<string, string | null> = {};
  if (rawActiveBySpace && typeof rawActiveBySpace === "object" && !Array.isArray(rawActiveBySpace)) {
    for (const [k, v] of Object.entries(rawActiveBySpace)) {
      if (isSpaceKeyDeleted(k)) continue;
      if (v === null) {
        activeBySpace[k] = null;
      } else if (typeof v === "string") {
        const mapped = mapId(v);
        if (validTabIds.has(mapped)) activeBySpace[k] = mapped;
      }
    }
  }
  const navHistoryBySpace: Record<string, string[]> = {};
  if (rawNavHistoryBySpace && typeof rawNavHistoryBySpace === "object" && !Array.isArray(rawNavHistoryBySpace)) {
    for (const [k, v] of Object.entries(rawNavHistoryBySpace)) {
      if (isSpaceKeyDeleted(k) || !Array.isArray(v)) continue;
      const seen = new Set<string>();
      const cleanedRev: string[] = [];
      for (let idx = v.length - 1; idx >= 0; idx -= 1) {
        const rawId = v[idx];
        if (typeof rawId !== "string") continue;
        const id = mapId(rawId);
        if (validTabIds.has(id) && !seen.has(id)) {
          seen.add(id);
          cleanedRev.push(id);
        }
      }
      if (cleanedRev.length > 0) navHistoryBySpace[k] = cleanedRev.reverse().slice(-maxNavHistory);
    }
  }
  return { activeBySpace, navHistoryBySpace };
}

/** Stable cross-window causal key identifying a single pane leaf across same-origin windows. */
export function canonicalCausalLeafKey(content: PaneContent): string | null {
  if (content.kind === "file") {
    const host = content.agentKey === "local" ? "local" : content.agentKey.split("/")[0] || "local";
    const resolved = fileAbsPath(content.path, content.absPath) ?? normalizeFilePath(content.path);
    return `file:${host}:${resolved}`;
  }
  if (content.kind === "ai-browser") {
    return `ai-browser:${content.hostId}:${content.spaceId}`;
  }
  if (content.kind === "web") {
    return `web:${content.browserSpaceId || content.webId}`;
  }
  if (content.kind === "agent") {
    return `agent:${content.agentKey}`;
  }
  if (content.kind === "diff") {
    return `diff:${content.deviceId}:${content.cwd}:${content.path}`;
  }
  if (content.kind === "portal") {
    return `portal:${content.hostId}:${content.agentKey}`;
  }
  if (content.kind === "tasks") {
    return "tasks:calendar-board";
  }
  return null;
}

/** Finds an existing matching file leaf in another tab so splitting into `targetTabId` preserves its leaf ID & dirty guard. */
export function findSameFileLeafInOtherTabs(
  tabs: readonly ShellTab[],
  targetTabId: string,
  key: string,
  path: string,
  absolute: string | undefined,
  ops: TreeOps,
  opts?: { lookupCwd?: (agentKey: string) => string | undefined; localHostId?: string | null; spaceKey?: string | null },
): SplitLeafNode | null {
  for (const t of tabs) {
    if (t.id === targetTabId) continue;
    for (const leaf of listLeaves(ops.root(t))) {
      if (
        leaf.content.kind === "file" &&
        sameFile(leaf.content, key, path, absolute, {
          existingCwd: opts?.lookupCwd?.(leaf.content.agentKey),
          localHostId: opts?.localHostId,
          spaceKey: opts?.spaceKey,
        })
      ) {
        return leaf;
      }
    }
  }
  return null;
}

/**
 * Reconciles a window's tabs against newer sibling-window causal close/delete ops before persisting,
 * so Window B saving an unrelated tab never resurrects an item closed or deleted in Window A.
 */
export function pruneShellTabsByCausalOps(
  tabs: ShellTab[],
  ops: TreeOps,
  causalOps: readonly ShellCausalOp[],
  getKnownSeq: (tab: ShellTab, leaf: SplitLeafNode) => number,
): { tabs: ShellTab[]; removedIds: Set<string> } {
  if (causalOps.length === 0 || tabs.length === 0) {
    return { tabs, removedIds: new Set() };
  }
  const removedIds = new Set<string>();
  let changed = false;
  const nextTabs: ShellTab[] = [];

  const leafMatchesOp = (tab: ShellTab, leaf: SplitLeafNode, op: ShellCausalOp): boolean => {
    if (op.kind === "close_leaf") {
      return canonicalCausalLeafKey(leaf.content) === op.key;
    }
    if (op.kind === "delete_space") {
      if (tab.docHostId && op.deviceId && tab.docHostId === op.deviceId && op.spaceId && tab.docSpaceId === op.spaceId) {
        return true;
      }
      const leafSpace = leaf.content.kind !== "agent" ? leaf.content.spaceKey : undefined;
      const tabSpace = tab.kind !== "agent" ? tab.spaceKey : undefined;
      return leafSpace === op.key || tabSpace === op.key;
    }
    if (op.kind === "delete_browser") {
      if (leaf.content.kind === "ai-browser") {
        return `${leaf.content.hostId}:${leaf.content.spaceId}` === op.key;
      }
      if (leaf.content.kind === "web" && leaf.content.browserSpaceId) {
        return `__local__:${leaf.content.browserSpaceId}` === op.key;
      }
    }
    return false;
  };

  for (const tab of tabs) {
    const before = ops.root(tab);
    const leaves = listLeaves(before);
    let root: SplitNode | null = before;
    let tabChanged = false;
    for (const leaf of leaves) {
      const knownSeq = getKnownSeq(tab, leaf);
      const killed = causalOps.some((op) => op.seq > knownSeq && leafMatchesOp(tab, leaf, op));
      if (!killed) continue;
      if (root) root = removeSplitLeaf(root, leaf.id);
      tabChanged = true;
    }
    if (!tabChanged) {
      nextTabs.push(tab);
      continue;
    }
    changed = true;
    if (!root) {
      removedIds.add(tab.id);
      continue;
    }
    const remaining = listLeaves(root);
    const nextFocus =
      tab.split?.focusedPaneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
        ? tab.split.focusedPaneId
        : remaining[0]!.id;
    const nextZoom =
      tab.split?.zoomedPaneId && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
        ? tab.split.zoomedPaneId
        : null;
    nextTabs.push(ops.apply(tab, root, nextFocus, nextZoom));
  }

  return changed ? { tabs: nextTabs, removedIds } : { tabs, removedIds };
}

export function isValidPersistedTab(rawTab: unknown): rawTab is ShellTab {
  if (!rawTab || typeof rawTab !== "object" || Array.isArray(rawTab)) return false;
  const t = rawTab as Record<string, unknown>;
  if (typeof t.id !== "string" || !t.id) return false;
  switch (t.kind) {
    case "agent":
      return typeof t.agentKey === "string" && t.agentKey.length > 0;
    case "file":
      return typeof t.agentKey === "string" && t.agentKey.length > 0 && typeof t.path === "string" && t.path.length > 0 && typeof t.title === "string";
    case "web":
      return typeof t.url === "string" && t.url.length > 0 && typeof t.title === "string";
    case "portal":
      return typeof t.hostId === "string" && t.hostId.length > 0 && typeof t.agentKey === "string" && t.agentKey.length > 0 && typeof t.title === "string";
    case "ai-browser":
      return typeof t.hostId === "string" && t.hostId.length > 0 && typeof t.spaceId === "string" && t.spaceId.length > 0 && typeof t.title === "string";
    case "diff":
      return typeof t.deviceId === "string" && t.deviceId.length > 0 && typeof t.cwd === "string" && typeof t.path === "string" && t.path.length > 0 && typeof t.staged === "boolean" && typeof t.title === "string";
    case "tasks":
      return typeof t.title === "string";
    default:
      return false;
  }
}

const EMPTY_REMOVED_IDS: ReadonlySet<string> = new Set();

export function isShellTabPinned(tab: ShellTab, ops: TreeOps): boolean {
  if ((tab.kind === "web" || tab.kind === "ai-browser" || tab.kind === "tasks") && tab.globalPinned) return true;
  if (!tab.split) return false;
  return listLeaves(ops.root(tab)).some(
    (leaf) => (leaf.content.kind === "web" || leaf.content.kind === "ai-browser" || leaf.content.kind === "tasks") && Boolean(leaf.content.globalPinned),
  );
}

export function pruneShellTabsToCap(
  tabs: ShellTab[],
  activeId: string | null | undefined,
  maxTabs: number,
  ops: TreeOps,
): { tabs: ShellTab[]; removedIds: ReadonlySet<string> } {
  if (tabs.length <= maxTabs) return { tabs, removedIds: EMPTY_REMOVED_IDS };
  const excess = tabs.length - maxTabs;
  const removed = new Set<string>();
  for (let i = 0; i < tabs.length && removed.size < excess; i += 1) {
    const t = tabs[i]!;
    if (t.id === activeId || isShellTabPinned(t, ops)) continue;
    removed.add(t.id);
  }
  for (let i = 0; i < tabs.length && removed.size < excess; i += 1) {
    const t = tabs[i]!;
    if (t.id === activeId || removed.has(t.id)) continue;
    removed.add(t.id);
  }
  if (removed.size === 0) return { tabs, removedIds: EMPTY_REMOVED_IDS };
  return { tabs: tabs.filter((t) => !removed.has(t.id)), removedIds: removed };
}

export function detachDirtySpaceLeaves(
  tabs: ShellTab[],
  dirtyMap: Readonly<Record<string, unknown>>,
  ops: TreeOps,
  matchesSpace: (tab: ShellTab, leaf: SplitLeafNode) => boolean,
): { tabs: ShellTab[]; preservedDirtyCount: number } {
  let preservedDirtyCount = 0;
  const nextTabs = tabs.map((t) => {
    let detached = false;
    let root = ops.root(t);
    for (const l of listLeaves(root)) {
      if (l.content.kind !== "file" || !dirtyMap[l.id] || !matchesSpace(t, l)) continue;
      preservedDirtyCount += 1;
      detached = true;
      root = updateLeafContent(root, l.id, (c) => (c.kind === "file" ? { ...c, spaceKey: null } : c));
    }
    if (!detached) return t;
    const { docHostId: _h, docSpaceId: _sid, docSpaceName: _sn, docTabId: _tid, docTabName: _tn, ...cleanTab } = ops.apply(t, root);
    return cleanTab.kind === "file" ? { ...cleanTab, spaceKey: null } : cleanTab;
  });
  return { tabs: nextTabs, preservedDirtyCount };
}
