import type { ShellState, ShellTab } from "./shellStore";
import { listLeaves, removeSplitLeaf, updateLeafContent, type PaneContent, type SplitLeafNode, type SplitNode } from "./splitTree";

type FilePane = Extract<PaneContent, { kind: "file" }> & { resolvedFrom?: string[] };
type TreeOps = {
  root: (tab: ShellTab) => SplitNode;
  apply: (tab: ShellTab, root: SplitNode, focus?: string) => ShellTab;
};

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

export function sameFile(c: PaneContent, key: string, path: string, absolute?: string): boolean {
  if (c.kind !== "file") return false;
  const target = normalizeFilePath(path);
  if ((c.agentKey === key && normalizeFilePath(c.path) === target) || isResolvedAlias(c, key, path)) {
    return true;
  }
  // Two computers can have identical absolute paths and entirely independent files.
  return Boolean(absolute && c.agentKey.split("/")[0] === key.split("/")[0] &&
    fileAbsPath(c.path, c.absPath) === absolute);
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
