/**
 * Lightweight, zero-RPC-dependency store tracking active/failed/unverified space-close operations.
 *
 * Kept separate from `spaceCloseLifecycle.ts` so `spaceSync.ts` (`buildHostSpaces`) and
 * `ShellSidebar.tsx` can hide `phase === "closing"` targets and their agents instantaneously
 * on frame 1 without introducing circular or network-layer imports.
 */
import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import * as storeMod from "../lib/store";
import { makeFallbackStore } from "./dirtyFilePanes";
const { agentSpace } = storeMod;
const makeStore = typeof storeMod.createStore === "function" ? storeMod.createStore : makeFallbackStore;

export type SpaceClosePhase = "closing" | "failed" | "unverified";

export interface SpaceCloseEntry {
  entryKey: string;
  attemptId: number;
  deviceId: string;
  spaceId?: string;
  spaceName: string;
  spaceKey: string;
  folder?: string;
  count: number;
  phase: SpaceClosePhase;
  /** True only after a successful `spaces.list` read-back confirmed the pinned space is still live. */
  verifiedPresent?: boolean;
  /** True when the host explicitly rejected due to read-only / permission denial (do not offer retry). */
  nonRetryable?: boolean;
  /** Agent keys provably belonging to this space at close start (empty when same-name spaces were ambiguous). */
  agentKeys?: readonly string[];
  message?: string;
  startedAt: number;
}

interface SpaceCloseState {
  entries: Record<string, SpaceCloseEntry>;
  /**
   * Unverified close verification locks keyed by `entryKey`.
   * Persists even if the user clicks 「忽略」 to hide the inline status bar or switches screens,
   * preventing a second destructive `space.delete` until `spaces.list` proves the space is still live
   * or confirms it gone.
   */
  unverifiedLocks: Record<string, SpaceCloseEntry>;
}

export const spaceCloseStore = makeStore<SpaceCloseState>({ entries: {}, unverifiedLocks: {} });

export function spaceCloseEntryKey(deviceId: string, spaceId?: string | null, spaceName?: string | null): string {
  const dev = deviceId.trim();
  const id = typeof spaceId === "string" ? spaceId.trim() : "";
  if (id) return `${dev}\u0000id:${id}`;
  return `${dev}\u0000name:${(spaceName ?? "").trim()}`;
}

export function findSpaceCloseEntry(
  entries: Readonly<Record<string, SpaceCloseEntry>>,
  space: { deviceId: string; spaceId?: string; name: string },
): SpaceCloseEntry | null {
  const exact = entries[spaceCloseEntryKey(space.deviceId, space.spaceId, space.name)];
  if (exact) return exact;
  if (!space.spaceId) {
    const byName = entries[spaceCloseEntryKey(space.deviceId, undefined, space.name)];
    if (byName && !byName.spaceId) return byName;
  }
  return null;
}

/**
 * Returns true ONLY when the exact pinned `(deviceId, spaceId)` (or orphan `(deviceId, spaceName)`
 * when no `spaceId` exists) is actively closing (`phase === "closing"`).
 * A freshly created same-name space with a different `spaceId` never matches and stays visible.
 */
export function isSpaceClosing(
  deviceId: string | null | undefined,
  spaceId?: string | null,
  spaceName?: string | null,
): boolean {
  const dev = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!dev) return false;
  const entries = spaceCloseStore.get().entries;
  const cleanId = typeof spaceId === "string" ? spaceId.trim() : "";
  if (cleanId) {
    return entries[spaceCloseEntryKey(dev, cleanId, spaceName)]?.phase === "closing";
  }
  const cleanName = typeof spaceName === "string" ? spaceName.trim() : "";
  if (!cleanName) return false;
  const byName = entries[spaceCloseEntryKey(dev, undefined, cleanName)];
  return Boolean(byName && !byName.spaceId && byName.phase === "closing");
}

/**
 * Returns true if `agent` belongs to an actively closing space (`phase === "closing"`) and should
 * be hidden from sidebar space/agent lists and blocked from open/split actions until settled.
 *
 * Guarantees:
 * - Never hides an agent on another host.
 * - Never hides an agent that moved to a different live space (`agentSpace(agent) !== entry.spaceName`).
 * - Never hides a fresh agent belonging to a same-name successor space (`sp.id !== entry.spaceId`).
 * - Still hides stale agents of the closing space even if `spaces` already removed `entry.spaceId`
 *   before the `agents` snapshot caught up (preventing orphan space resurrection and duplicate closes).
 */
/**
 * Returns all candidate space names for a desktop agent.
 * - Prefers authoritative host metadata (`agent.spaceId` matched in `hostSpaces`, then `agent.spaceName`),
 *   which always yields an unambiguous 1-element match.
 * - On legacy hosts without `spaceId`/`spaceName`, collects ALL distinct `hostSpaces` names matching
 *   `where === name || where.startsWith(name + " / ")`, sorted longest-first so `length > 1` reliably
 *   flags prefix/tab collisions (e.g. `"甲空间"` + tab `"验收"` vs space `"甲空间 / 验收"`).
 */
export function matchDesktopAgentSpaces(
  agent: Pick<Agent, "where"> & { spaceId?: string | null; spaceName?: string | null },
  hostSpaces?: readonly Pick<SpaceInfo, "id" | "name">[],
): string[] {
  const authId = typeof agent.spaceId === "string" ? agent.spaceId.trim() : "";
  const authName = typeof agent.spaceName === "string" ? agent.spaceName.trim() : "";
  if (authId && Array.isArray(hostSpaces) && hostSpaces.length > 0) {
    const byId = hostSpaces.find((sp) => typeof sp?.id === "string" && sp.id.trim() === authId);
    const catalogName = typeof byId?.name === "string" ? byId.name.trim() : "";
    if (catalogName) return [catalogName];
  }
  if (authName) return [authName];
  const raw = typeof agent.where === "string" ? agent.where.trim() : "";
  if (!raw) return [];
  if (Array.isArray(hostSpaces) && hostSpaces.length > 0) {
    const matches: string[] = [];
    for (let i = 0; i < hostSpaces.length; i++) {
      const name = typeof hostSpaces[i]?.name === "string" ? hostSpaces[i]!.name.trim() : "";
      if (!name || matches.includes(name)) continue;
      if (raw === name || raw.startsWith(`${name} / `)) matches.push(name);
    }
    if (matches.length > 0) {
      matches.sort((a, b) => b.length - a.length);
      return matches;
    }
  }
  const fallback = agentSpace(agent);
  return fallback ? [fallback] : [];
}

/**
 * Resolves the primary display space name for a desktop agent using authoritative `spaceId`/`spaceName`
 * when available, or `hostSpaces` longest-prefix matching on legacy wires.
 */
export function resolveDesktopAgentSpace(
  agent: Pick<Agent, "where"> & { spaceId?: string | null; spaceName?: string | null },
  hostSpaces?: readonly Pick<SpaceInfo, "id" | "name">[],
): string | undefined {
  return matchDesktopAgentSpaces(agent, hostSpaces)[0];
}

export function isAgentHiddenBySpaceClose(
  agent: Pick<Agent, "key" | "deviceId" | "where" | "cwd"> & { spaceId?: string | null; spaceName?: string | null },
  hostSpaces?: readonly Pick<SpaceInfo, "id" | "name">[],
): boolean {
  const entries = spaceCloseStore.get().entries;
  const keys = Object.keys(entries);
  if (keys.length === 0) return false;
  const dev = agent.deviceId?.trim();
  if (!dev) return false;
  const liveSpaceName = (resolveDesktopAgentSpace(agent, hostSpaces) ?? "").trim();
  const agSpaceId = typeof agent.spaceId === "string" ? agent.spaceId.trim() : "";

  for (let i = 0; i < keys.length; i++) {
    const entry = entries[keys[i]!]!;
    if (entry.phase !== "closing" || entry.deviceId !== dev) continue;
    if (agSpaceId && entry.spaceId && agSpaceId !== entry.spaceId) continue;
    const entryName = entry.spaceName.trim();
    // If the agent has already moved to a different space, never hide it.
    if (liveSpaceName && entryName && liveSpaceName !== entryName) continue;
    if (entry.agentKeys && entry.agentKeys.includes(agent.key)) return true;
    if (!entryName || liveSpaceName !== entryName) continue;
    if (agSpaceId && entry.spaceId && agSpaceId === entry.spaceId) return true;
    const hasSuccessor = Boolean(
      entry.spaceId &&
        Array.isArray(hostSpaces) &&
        hostSpaces.some((sp) => sp && sp.id && sp.id !== entry.spaceId && sp.name.trim() === entryName),
    );
    if (hasSuccessor) continue;
    if (!entry.spaceId) return true;
    if (Array.isArray(hostSpaces) && hostSpaces.some((sp) => sp && sp.id === entry.spaceId)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the active blocking close record if starting a new destructive `space.delete` for `space`
 * must be blocked:
 * - Same pinned `(deviceId, spaceId)` is `closing`, `unverified && !verifiedPresent`, or has an active
 *   post-dismiss unverified verification lock.
 * - An ID-less orphan row (`!space.spaceId`) matching the `(deviceId, spaceName)` of an active `closing`
 *   or unverified pinned close is also blocked so losing `spaceId` can never downgrade to a name-only reissue.
 * - A distinct same-name successor (`space.spaceId !== locked.spaceId`) is NEVER blocked.
 */
export function findPendingSpaceCloseLock(
  space: { deviceId: string; spaceId?: string; name: string },
): SpaceCloseEntry | null {
  const dev = space.deviceId.trim();
  if (!dev) return null;
  const cleanId = typeof space.spaceId === "string" ? space.spaceId.trim() : "";
  const cleanName = space.name.trim();
  const { entries, unverifiedLocks } = spaceCloseStore.get();
  if (cleanId) {
    const key = spaceCloseEntryKey(dev, cleanId, cleanName);
    const active = entries[key];
    if (active && (active.phase === "closing" || (active.phase === "unverified" && !active.verifiedPresent))) {
      return active;
    }
    return unverifiedLocks[key] ?? null;
  }
  const orphanKey = spaceCloseEntryKey(dev, undefined, cleanName);
  const orphanActive = entries[orphanKey];
  if (orphanActive && (orphanActive.phase === "closing" || (orphanActive.phase === "unverified" && !orphanActive.verifiedPresent))) {
    return orphanActive;
  }
  if (unverifiedLocks[orphanKey]) return unverifiedLocks[orphanKey]!;
  if (!cleanName) return null;
  for (const active of Object.values(entries)) {
    if (active.deviceId !== dev || active.spaceName.trim() !== cleanName) continue;
    if (active.phase === "closing" || (active.phase === "unverified" && !active.verifiedPresent)) return active;
  }
  for (const locked of Object.values(unverifiedLocks)) {
    if (locked.deviceId === dev && locked.spaceName.trim() === cleanName) return locked;
  }
  return null;
}

/**
 * Returns true when the right-click 「关闭空间…」 item should be disabled because the row already
 * shows an active `closing` or `unverified && !verifiedPresent` status bar with 「重新核实」.
 */
export function isSpaceCloseMenuBlocked(
  entries: Readonly<Record<string, SpaceCloseEntry>>,
  space: { deviceId: string; spaceId?: string; name: string },
): boolean {
  const entry = findSpaceCloseEntry(entries, space);
  if (entry) {
    if (entry.phase === "closing") return true;
    if (entry.phase === "unverified" && !entry.verifiedPresent) return true;
  }
  if (!space.spaceId) {
    const dev = space.deviceId.trim();
    const cleanName = space.name.trim();
    if (dev && cleanName) {
      for (const candidate of Object.values(entries)) {
        if (candidate.deviceId !== dev || candidate.spaceName.trim() !== cleanName) continue;
        if (candidate.phase === "closing" || (candidate.phase === "unverified" && !candidate.verifiedPresent)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function setSpaceCloseEntry(entry: SpaceCloseEntry): void {
  spaceCloseStore.set((prev) => {
    const nextLocks = { ...prev.unverifiedLocks };
    if (entry.phase === "unverified" && !entry.verifiedPresent) {
      nextLocks[entry.entryKey] = entry;
    } else if (entry.phase === "failed" || (entry.phase === "unverified" && entry.verifiedPresent === true)) {
      delete nextLocks[entry.entryKey];
    }
    return {
      entries: { ...prev.entries, [entry.entryKey]: entry },
      unverifiedLocks: nextLocks,
    };
  });
}

/** Hides the visible status bar (e.g. user clicked 「忽略」) while preserving any active unverified read-back lock. */
export function dismissSpaceCloseEntry(entryKey: string): void {
  spaceCloseStore.set((prev) => {
    if (!(entryKey in prev.entries)) return prev;
    const next = { ...prev.entries };
    delete next[entryKey];
    return { ...prev, entries: next };
  });
}

/** Clears both the visible status entry AND any underlying unverified lock (after confirmed settle or reconciliation). */
export function resolveSpaceCloseEntry(entryKey: string): void {
  spaceCloseStore.set((prev) => {
    if (!(entryKey in prev.entries) && !(entryKey in prev.unverifiedLocks)) return prev;
    const nextEntries = { ...prev.entries };
    const nextLocks = { ...prev.unverifiedLocks };
    delete nextEntries[entryKey];
    delete nextLocks[entryKey];
    return { entries: nextEntries, unverifiedLocks: nextLocks };
  });
}

/** Releases an unverified read-back lock once `spaces.list` proves the pinned space is still live. */
export function clearUnverifiedCloseLock(entryKey: string): void {
  spaceCloseStore.set((prev) => {
    if (!(entryKey in prev.unverifiedLocks)) return prev;
    const nextLocks = { ...prev.unverifiedLocks };
    delete nextLocks[entryKey];
    return { ...prev, unverifiedLocks: nextLocks };
  });
}

export function clearSpaceCloseStoreForTest(): void {
  spaceCloseStore.set({ entries: {}, unverifiedLocks: {} });
}

export interface SpaceCloseTabLike {
  docHostId?: string;
  docSpaceId?: string;
  docSpaceName?: string;
}

export interface SpaceCloseLeafLike {
  id: string;
  content: {
    kind: string;
    agentKey?: string;
    spaceKey?: string | null;
    globalPinned?: boolean;
  };
}

/**
 * Returns true when a workbench tab belongs strictly to a space currently in `phase === "closing"`
 * AND holds NO unsaved dirty file pane.
 *
 * - Any tab with a dirty file pane (`dirtyMap[leaf.id]`) stays visible so unsaved edits can be saved/copied.
 * - Synced doc tabs with `docSpaceId` match ONLY exact `(docHostId, docSpaceId)` — never hiding a
 *   same-name successor with a different `spaceId` or a space on another host.
 * - Restores automatically in place as soon as the entry leaves `phase === "closing"`.
 */
export function isTabHiddenBySpaceClose(
  tab: SpaceCloseTabLike,
  leaves: readonly SpaceCloseLeafLike[],
  lookupAgent: (agentKey: string) => (Pick<Agent, "deviceId" | "where" | "cwd"> & { key?: string }) | undefined,
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
  dirtyMap?: Readonly<Record<string, unknown>>,
): boolean {
  const entries = spaceCloseStore.get().entries;
  const keys = Object.keys(entries);
  if (keys.length === 0) return false;
  if (dirtyMap && leaves.some((l) => l.content.kind === "file" && Boolean(dirtyMap[l.id]))) {
    return false;
  }
  if (tab.docHostId) {
    if (tab.docSpaceId) {
      return entries[spaceCloseEntryKey(tab.docHostId, tab.docSpaceId, tab.docSpaceName)]?.phase === "closing";
    }
    if (isSpaceClosing(tab.docHostId, undefined, tab.docSpaceName)) return true;
  }
  if (leaves.length === 0) return false;
  let matchedClosing = false;
  for (let i = 0; i < leaves.length; i++) {
    const c = leaves[i]!.content;
    if (c.globalPinned && (c.kind === "ai-browser" || c.kind === "web" || c.kind === "tasks")) {
      return false;
    }
    if (c.agentKey) {
      const ag = lookupAgent(c.agentKey);
      if (ag) {
        if (!isAgentHiddenBySpaceClose({ ...ag, key: ag.key ?? c.agentKey }, hostSpacesMap?.[ag.deviceId])) return false;
        matchedClosing = true;
        continue;
      }
      const provablyClosing = keys.some((k) => {
        const e = entries[k]!;
        return e.phase === "closing" && Boolean(e.agentKeys?.includes(c.agentKey!));
      });
      if (!provablyClosing) return false;
      matchedClosing = true;
      continue;
    }
    if (c.spaceKey && (c.kind === "file" || c.kind === "diff")) {
      const sep = c.spaceKey.indexOf("\u0000");
      if (sep > 0) {
        const devId = c.spaceKey.slice(0, sep);
        const spName = c.spaceKey.slice(sep + 1).trim();
        const hostSpaces = hostSpacesMap?.[devId];
        const hiddenByName = keys.some((k) => {
          const e = entries[k]!;
          if (e.phase !== "closing" || e.deviceId !== devId || e.spaceName.trim() !== spName) return false;
          const hasSuccessor = Boolean(
            e.spaceId &&
              Array.isArray(hostSpaces) &&
              hostSpaces.some((sp) => sp && sp.id && sp.id !== e.spaceId && sp.name.trim() === spName),
          );
          return !hasSuccessor;
        });
        if (hiddenByName) {
          matchedClosing = true;
          continue;
        }
      }
    }
    return false;
  }
  return matchedClosing;
}

/** Filters out spaces currently in `phase === "closing"` by exact pinned `(hostId, sp.id)` (never hides same-name successors). */
export function filterVisibleHostSpacesForClose<S extends Pick<SpaceInfo, "id" | "name">>(
  spacesMap: Record<string, readonly S[] | undefined>,
): Record<string, readonly S[]> {
  const entries = spaceCloseStore.get().entries;
  const hasClosing = Object.values(entries).some((e) => e.phase === "closing");
  if (!hasClosing) return spacesMap as Record<string, readonly S[]>;
  const out: Record<string, readonly S[]> = {};
  for (const [hostId, list] of Object.entries(spacesMap)) {
    if (!Array.isArray(list)) continue;
    out[hostId] = list.filter((sp) => !isSpaceClosing(hostId, sp.id, sp.name));
  }
  return out;
}

/** Returns the active `phase === "closing"` entry owning `agentKey` (pinned by `(deviceId, spaceId)` / `agentKeys`), or null. */
export function findClosingSpaceForAgentKey(
  agentKey: string | null | undefined,
  agents: readonly Pick<Agent, "key" | "deviceId" | "where" | "cwd">[],
  rawSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[] | undefined>,
): SpaceCloseEntry | null {
  if (!agentKey) return null;
  const entries = spaceCloseStore.get().entries;
  const values = Object.values(entries);
  if (values.length === 0) return null;
  const ag = agents.find((a) => a.key === agentKey);
  if (ag) {
    const hostSpaces = rawSpacesMap?.[ag.deviceId];
    if (!isAgentHiddenBySpaceClose(ag, hostSpaces)) return null;
    const liveSp = (agentSpace(ag) ?? "").trim();
    for (const e of values) {
      if (e.phase !== "closing" || e.deviceId !== ag.deviceId) continue;
      if (e.agentKeys?.includes(ag.key)) return e;
      if (liveSp && e.spaceName.trim() === liveSp) return e;
    }
    return null;
  }
  for (const e of values) {
    if (e.phase === "closing" && e.agentKeys?.includes(agentKey)) return e;
  }
  return null;
}

/** Returns the closing space name when `selectedSpace` or `tabAgentKey` targets a space currently in `phase === "closing"`. */
export function findClosingSpaceNameForPanelTarget(
  selectedSpace: string | null,
  tabAgentKey: string | null,
  agents: readonly Pick<Agent, "key" | "deviceId" | "where" | "cwd">[],
  rawSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[] | undefined>,
): string | null {
  if (selectedSpace) {
    return findClosingSpaceForSpaceKey(selectedSpace, rawSpacesMap)?.spaceName ?? null;
  }
  return findClosingSpaceForAgentKey(tabAgentKey, agents, rawSpacesMap)?.spaceName ?? null;
}

/** True when a non-doc tab holds an unsaved dirty file leaf belonging to a space currently in `phase === "closing"`. */
export function isClosingSpaceDirtyFileTab(
  tab: SpaceCloseTabLike,
  leaves: readonly SpaceCloseLeafLike[],
  dirtyMap: Readonly<Record<string, unknown>>,
  rawSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[] | undefined>,
): boolean {
  if (tab.docHostId) return false;
  return leaves.some(
    (l) =>
      l.content.kind === "file" &&
      Boolean(dirtyMap[l.id]) &&
      Boolean(findClosingSpaceForSpaceKey(l.content.spaceKey, rawSpacesMap)),
  );
}
/** Returns the active `phase === "closing"` entry matching `spaceKey` when NO same-name successor exists on that host. */
export function findClosingSpaceForSpaceKey(
  spaceKey: string | null | undefined,
  rawSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[] | undefined>,
): SpaceCloseEntry | null {
  if (!spaceKey) return null;
  const sep = spaceKey.indexOf("\u0000");
  if (sep <= 0) return null;
  const devId = spaceKey.slice(0, sep);
  const spName = spaceKey.slice(sep + 1).trim();
  if (!devId || !spName) return null;
  const hostSpaces = rawSpacesMap?.[devId];
  for (const e of Object.values(spaceCloseStore.get().entries)) {
    if (e.phase !== "closing" || e.deviceId !== devId || e.spaceName.trim() !== spName) continue;
    const hasSuccessor = Boolean(
      e.spaceId &&
        Array.isArray(hostSpaces) &&
        hostSpaces.some((sp) => sp && sp.id && sp.id !== e.spaceId && sp.name.trim() === spName),
    );
    if (!hasSuccessor) return e;
  }
  return null;
}

export interface DesktopSpaceCloseTarget {
  id: string;
  deviceId: string;
  spaceId?: string;
  name: string;
  folder?: string;
  color?: string;
  active?: boolean;
  isWorktree?: boolean;
  count: number;
  blocked?: number;
  best?: string;
  latest?: number;
  expectedAgentKeys?: readonly string[];
  openedAtHasSpaces?: boolean;
}

export interface DesktopSpaceCloseVerdict {
  status: "ready" | "grew" | "identity_changed" | "ambiguous" | "unknown";
  totalCount: number;
  agentKeys: string[];
  resolvedSpaceId?: string;
  reason?: string;
  updatedTarget?: DesktopSpaceCloseTarget;
}

export function isUnverifiedCloseError(
  err: { code?: string; message?: string; uncertain?: boolean } | null | undefined,
): boolean {
  if (!err || typeof err !== "object") return false;
  if (err.uncertain === true) return true;
  if (err.uncertain === false) return false;
  const code = (err.code ?? "").toLowerCase();
  if (
    code === "forbidden" ||
    code === "bad_request" ||
    code === "conflict" ||
    code === "not_found" ||
    code === "unsupported" ||
    code === "unauthorized" ||
    code === "internal"
  ) {
    return false;
  }
  if (code === "timeout" || code === "disconnected") return true;
  const msg = err.message ?? "";
  if (/未连上|没连上|不在线|连接已关闭|连接刚断开|not connected|host offline/i.test(msg)) {
    return false;
  }
  return /timeout|timed out|超时|没有响应|没有及时回应|电脑端断开了连接|直连断开了|连接断开|已断开连接/i.test(msg);
}

/** Strictly validates a `spaces.list` probe payload; rejects malformed containers or incomplete entries. */
export function parseVerifiedDesktopSpacesList(probe: unknown): SpaceInfo[] | null {
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) return null;
  if ((probe as { ok?: unknown }).ok === false || (probe as { error?: unknown }).error) return null;
  const raw = (probe as { spaces?: unknown }).spaces;
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!id || !name) return null;
  }
  return raw as SpaceInfo[];
}

/**
 * Evaluates the FULL live scope of a desktop space-close target (including hidden plain shells and
 * host-reported terminal counts, never relying on sidebar visibility filters) and detects identity
 * replacement, orphan drift, legacy `where` ambiguity, or membership growth while a confirm modal is open.
 */
export function evaluateDesktopSpaceCloseScope(
  target: DesktopSpaceCloseTarget,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name" | "terminals">[] | undefined>,
  agentsMap: Record<string, readonly Agent[] | undefined>,
  docTabAgentKeys?: ReadonlySet<string>,
): DesktopSpaceCloseVerdict {
  const dev = target.deviceId.trim();
  const cleanId = typeof target.spaceId === "string" ? target.spaceId.trim() : "";
  const cleanName = target.name.trim();
  const hostSpaces = spacesMap[dev];
  const hasHostSpaces = Array.isArray(hostSpaces);
  const rawHostAgents = agentsMap[dev];
  const hasHostAgents = Array.isArray(rawHostAgents);
  const hostAgents = hasHostAgents ? rawHostAgents : [];
  const liveByKey = new Map(hostAgents.map((a) => [a.key, a]));

  const sameNameSpaces =
    hasHostSpaces && cleanName
      ? hostSpaces.filter((sp) => sp && typeof sp.name === "string" && sp.name.trim() === cleanName)
      : [];
  const matchedSpace = cleanId
    ? (hasHostSpaces ? hostSpaces.find((sp) => sp && sp.id === cleanId) : undefined)
    : sameNameSpaces.length === 1
      ? sameNameSpaces[0]
      : undefined;

  const agentKeySet = new Set<string>();
  const seenAuthIds = new Set<string>();
  let ambiguous = false;

  for (let i = 0; i < hostAgents.length; i++) {
    const ag = hostAgents[i]!;
    if (!ag?.key) continue;
    const agSpaceId = typeof ag.spaceId === "string" ? ag.spaceId.trim() : "";
    if (cleanId) {
      if (agSpaceId) {
        if (agSpaceId === cleanId) {
          agentKeySet.add(ag.key);
          seenAuthIds.add(agSpaceId);
        }
        continue;
      }
      if (docTabAgentKeys?.has(ag.key)) {
        agentKeySet.add(ag.key);
        continue;
      }
      const matches = matchDesktopAgentSpaces(ag, hostSpaces);
      if (cleanName && matches[0] === cleanName) {
        if (matches.length > 1) ambiguous = true;
        if (sameNameSpaces.length <= 1) agentKeySet.add(ag.key);
      } else if (cleanName && matches.length > 1 && target.expectedAgentKeys?.includes(ag.key)) {
        ambiguous = true;
      }
    } else {
      const matches = matchDesktopAgentSpaces(ag, hostSpaces);
      if (cleanName && matches[0] === cleanName) {
        if (matches.length > 1) ambiguous = true;
        agentKeySet.add(ag.key);
        if (agSpaceId) seenAuthIds.add(agSpaceId);
      } else if (cleanName && matches.length > 1 && target.expectedAgentKeys?.includes(ag.key)) {
        ambiguous = true;
      }
    }
  }

  const agentKeys = [...agentKeySet];
  const reportedTerminals =
    matchedSpace && typeof matchedSpace.terminals === "number" && Number.isFinite(matchedSpace.terminals)
      ? Math.max(0, Math.trunc(matchedSpace.terminals))
      : 0;
  const totalCount = Math.max(agentKeys.length, reportedTerminals);
  const resolvedSpaceId =
    cleanId ||
    (seenAuthIds.size === 1 ? [...seenAuthIds][0] : undefined) ||
    (matchedSpace?.id?.trim() || undefined);

  if (cleanId && hasHostSpaces && !matchedSpace) {
    const hasSuccessor = sameNameSpaces.some((sp) => sp.id && sp.id !== cleanId);
    return {
      status: "identity_changed",
      totalCount: 0,
      agentKeys: [],
      reason: hasSuccessor
        ? `原空间「${cleanName || "空间"}」已被同名新空间替换，已取消关闭，不会影响新空间。`
        : `原空间「${cleanName || "空间"}」已不存在，无需再关闭。`,
    };
  }

  if (ambiguous || seenAuthIds.size > 1 || (cleanId && seenAuthIds.size === 1 && !seenAuthIds.has(cleanId))) {
    return {
      status: "ambiguous",
      totalCount,
      agentKeys,
      ...(resolvedSpaceId ? { resolvedSpaceId } : {}),
      reason: `空间「${cleanName || "空间"}」与同名路径存在歧义，暂无法确认归属，请刷新后再试。`,
    };
  }

  const expectedKeys = target.expectedAgentKeys;
  if (!cleanId) {
    if (Array.isArray(expectedKeys) && expectedKeys.length > 0) {
      const expectedSet = new Set(expectedKeys);
      const hasOverlap = agentKeys.some((k) => expectedSet.has(k));
      const reclassified = expectedKeys.some((k) => liveByKey.has(k) && !agentKeySet.has(k));
      if (!hasOverlap || reclassified) {
        return {
          status: "identity_changed",
          totalCount,
          agentKeys,
          reason: `原空间「${cleanName || "空间"}」归属已变化，无法确认是否为同一空间，已阻止按名称关闭，请刷新后再试。`,
        };
      }
      if (target.openedAtHasSpaces && sameNameSpaces.length > 0) {
        return {
          status: "identity_changed",
          totalCount,
          agentKeys,
          reason: `空间「${cleanName || "空间"}」已出现新的同名空间，已阻止按名称关闭，请刷新后确认。`,
        };
      }
    } else if (agentKeys.length === 0) {
      return {
        status: "identity_changed",
        totalCount: 0,
        agentKeys: [],
        reason: `未能确认空间「${cleanName || "空间"}」的稳定标识，已阻止按名称关闭，请刷新后再试。`,
      };
    }
  }

  if (!hasHostSpaces && !hasHostAgents) {
    return {
      status: "unknown",
      totalCount,
      agentKeys,
      reason: `当前尚未同步空间「${cleanName || "空间"}」的终端列表，暂无法确认是否为空，请刷新后再试。`,
    };
  }

  if (Array.isArray(expectedKeys)) {
    const expectedSet = new Set(expectedKeys);
    const hasNewAgent = agentKeys.some((k) => !expectedSet.has(k));
    const countGrew = totalCount > Math.max(target.count, expectedKeys.length);
    const reclassified = expectedKeys.some((k) => liveByKey.has(k) && !agentKeySet.has(k));
    if (reclassified) {
      return {
        status: "identity_changed",
        totalCount,
        agentKeys,
        ...(resolvedSpaceId ? { resolvedSpaceId } : {}),
        reason: `空间「${cleanName || "空间"}」归属已更新，请刷新后重新确认。`,
      };
    }
    if (hasNewAgent || countGrew) {
      return {
        status: "grew",
        totalCount,
        agentKeys,
        ...(resolvedSpaceId ? { resolvedSpaceId } : {}),
        reason: `空间「${cleanName || "空间"}」内容已变化，当前有 ${totalCount} 个运行中的终端或会话`,
        updatedTarget: {
          ...target,
          ...(resolvedSpaceId && !cleanId ? { spaceId: resolvedSpaceId } : {}),
          count: totalCount,
          expectedAgentKeys: agentKeys,
        },
      };
    }
  }

  return {
    status: "ready",
    totalCount,
    agentKeys,
    ...(resolvedSpaceId ? { resolvedSpaceId } : {}),
    ...(resolvedSpaceId && !cleanId
      ? {
          updatedTarget: {
            ...target,
            spaceId: resolvedSpaceId,
            count: totalCount,
            ...(expectedKeys ? { expectedAgentKeys: agentKeys } : {}),
          },
        }
      : {}),
  };
}

/**
 * Resolves the target space for spawning/splitting a terminal on `hostId`, blocking any attempt to
 * target a space in `phase === "closing"` (including detached dirty-file tabs or closing-only hosts).
 */
export function resolveSpawnSpaceTarget(opts: {
  hostId: string; hostSpacesList: readonly SpaceInfo[]; splitTarget?: boolean;
  preferredSpace: string | null; selHost: string | null; selSpace: string | null;
  activeAgent?: Pick<Agent, "key" | "deviceId" | "where" | "cwd" | "spaceId" | "spaceName">;
  targetTab?: { docHostId?: string; docSpaceId?: string; docSpaceName?: string };
  targetSpaceKey?: string | null;
}): { blockedReason: string } | { blockedReason: null; spaceName: string | null; matchedSpace?: SpaceInfo } {
  const { hostId, hostSpacesList, splitTarget, preferredSpace, selHost, selSpace, activeAgent, targetTab, targetSpaceKey } = opts;
  const openSpaces = hostSpacesList.filter((sp) => !isSpaceClosing(hostId, sp.id, sp.name));
  const agentSp = activeAgent?.deviceId === hostId ? resolveDesktopAgentSpace(activeAgent, hostSpacesList) ?? null : null;
  const tabSp = targetTab?.docHostId === hostId && targetTab.docSpaceName ? targetTab.docSpaceName : null;
  const selSp = selHost === hostId ? selSpace : null;
  const spaceName = splitTarget ? preferredSpace ?? agentSp ?? tabSp ?? selSp : preferredSpace ?? selSp ?? agentSp ?? tabSp;
  const targetDocId = splitTarget && targetTab?.docHostId === hostId ? targetTab.docSpaceId : undefined;
  const matchedOpenByName = targetDocId ? openSpaces.find((sp) => sp.id === targetDocId) : spaceName ? openSpaces.find((sp) => sp.name === spaceName) : undefined;
  const matchedRaw = (targetDocId ? hostSpacesList.find((sp) => sp.id === targetDocId) : undefined) ?? (spaceName ? hostSpacesList.find((sp) => sp.name === spaceName) : undefined);
  const closingByTabKey = !preferredSpace && !selSp && targetSpaceKey ? findClosingSpaceForSpaceKey(targetSpaceKey, { [hostId]: hostSpacesList }) : null;
  const closingByAgent = !preferredSpace && !selSp && activeAgent?.deviceId === hostId && isAgentHiddenBySpaceClose(activeAgent, hostSpacesList);
  const targetIsClosing = Boolean(
    closingByTabKey || closingByAgent ||
    (!matchedOpenByName && ((matchedRaw && isSpaceClosing(hostId, matchedRaw.id, matchedRaw.name)) || (!matchedRaw && spaceName && isSpaceClosing(hostId, targetDocId, spaceName)))),
  );
  if (targetIsClosing) {
    return { blockedReason: `空间「${closingByTabKey?.spaceName || matchedRaw?.name || spaceName || "当前空间"}」正在关闭，请先切换到其他空间再新建终端` };
  }
  const matchedSpace = matchedOpenByName ?? (spaceName ? undefined : openSpaces.find((sp) => sp.active) ?? openSpaces[0]);
  if (!spaceName && !matchedSpace && hostSpacesList.length > 0) {
    return { blockedReason: "当前空间正在关闭，暂无可用空间，请稍候或先新建空间" };
  }
  return { blockedReason: null, spaceName, matchedSpace };
}
