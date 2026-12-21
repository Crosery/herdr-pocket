import type { Agent } from "@herdr-pocket/protocol";
import { createStore } from "./store";

// ---------------------------------------------------------------------------
// Shared Structural Duck-Typed Runtime Contract (forward-compatible across hosts)
// ---------------------------------------------------------------------------

export interface AgentProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  elapsedSec?: number;
  cpuPct?: number;
  rssKb?: number;
  state?: string;
  ports?: number[];
}

export type AgentTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface AgentTodoItem {
  id: string;
  content: string;
  status: AgentTodoStatus;
  priority?: string;
  activeForm?: string;
}

export interface AgentTodoSummary {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
}

export interface AgentTodoList {
  items: AgentTodoItem[];
  source: string;
  harness: string;
  updatedAt: number;
  summary: AgentTodoSummary;
}

export interface AgentRuntimeInfo {
  processes: AgentProcessInfo[];
  todoList?: AgentTodoList;
}

export type AgentWithRuntime = Agent & { runtime?: AgentRuntimeInfo };

// ---------------------------------------------------------------------------
// Floating Overlay Coordinator Constants (Zero Magic Numbers)
// ---------------------------------------------------------------------------

export const FLOATING_DOCK_STORAGE_KEY = "herdr-pocket-floating-dock-tucked-v1";
export const FLOATING_DOCK_PINNED_STORAGE_KEY = "herdr-pocket-floating-dock-pinned-v1";
/** Per-space (`${hostId}:${spaceId}`) persistent user tuck preference storage key. */
export const FLOATING_DOCK_SPACE_TUCKED_STORAGE_KEY = "herdr-pocket-floating-dock-space-tucked-v1";
export const FLOATING_DOCK_WORKSPACE_KEY = "__workspace__";

/** Auto-tuck floating overlays when simultaneous floating layers/items reach this count. */
export const MULTI_OVERLAY_AUTO_TUCK_THRESHOLD = 2;
/** Pane width threshold below which stacked floating layers prefer auto-tucking. */
export const NARROW_PANE_AUTO_TUCK_WIDTH_PX = 520;
/** Vertical breathing gap between primary AI Browser PiP and secondary Session Portal PiP. */
export const SECONDARY_OVERLAY_GAP_PX = 12;
/** Vertical anchor of `.aib-pip.is-below-head` relative to `.v3-main`. */
export const AIB_PIP_TOP_IN_MAIN_PX = 38;
/** Standard `.v3-pane-head` height separating `.v3-main` from the pane content container. */
export const PANE_HEAD_HEIGHT_PX = 30;
/** Base `top` anchor of `.session-portal-pip` inside the pane body. */
export const SESSION_PORTAL_BASE_TOP_PX = 14;
/** Height of the collapsed `.aib-pip.is-collapsed` pill when left on canvas. */
export const AIB_PIP_COLLAPSED_HEIGHT_PX = 38;
/** LRU entry cap on per-agent dock/fallback state maps so ephemeral agent keys never leak. */
export const MAX_DOCK_AGENT_ENTRIES = 128;
/** Leading+trailing sessionStorage persist coalescing window for rapid floating dock toggles. */
export const FLOATING_DOCK_PERSIST_COALESCE_MS = 120;

export interface FloatingOverlayLayer {
  aiBrowserCount: number;
  aiBrowserHeight: number;
  aiBrowserExpanded: boolean;
  portalCount: number;
  urgentHandoff: boolean;
}

export interface FloatingDockState {
  tuckedByAgent: Record<string, boolean>;
  pinnedOpenByAgent: Record<string, boolean>;
  layersByAgent: Record<string, FloatingOverlayLayer>;
  /** Persistent user tuck intent keyed by composite `${hostId}:${spaceId}` (never auto-popped back by modal close or tab switch). */
  tuckedBySpace?: Record<string, boolean>;
  /** Active composite `${hostId}:${spaceId}` keys associated with each dock agent key so per-agent untuck & urgent handoff clear matching space tucks. */
  spaceKeysByAgent?: Record<string, string[]>;
}

export interface FloatingOverlaySummary {
  agentKey: string;
  aiBrowserCount: number;
  portalCount: number;
  totalCount: number;
  tucked: boolean;
  urgentHandoff: boolean;
  secondaryOffsetPx: number;
}

const EMPTY_LAYER: FloatingOverlayLayer = {
  aiBrowserCount: 0,
  aiBrowserHeight: 0,
  aiBrowserExpanded: false,
  portalCount: 0,
  urgentHandoff: false,
};

function normalizeDockKey(agentKey?: string | null): string {
  const trimmed = agentKey?.trim();
  return trimmed ? trimmed : FLOATING_DOCK_WORKSPACE_KEY;
}

function capRecordLru<V>(
  record: Record<string, V>,
  maxEntries: number,
  keepKey?: string,
): Record<string, V> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  let excess = keys.length - maxEntries;
  for (let i = 0; i < keys.length && excess > 0; i += 1) {
    const candidate = keys[i]!;
    if (candidate === keepKey) continue;
    delete record[candidate];
    excess -= 1;
  }
  return record;
}

function setLruEntry<V>(
  prev: Record<string, V>,
  key: string,
  value: V,
  maxEntries: number,
): Record<string, V> {
  const next: Record<string, V> = { ...prev };
  if (key in next) delete next[key];
  next[key] = value;
  return capRecordLru(next, maxEntries, key);
}

function readSessionBoolMap(storageKey: string): Record<string, boolean> {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return capRecordLru(out, MAX_DOCK_AGENT_ENTRIES);
  } catch {
    return {};
  }
}

function readPersistentBoolMap(storageKey: string): Record<string, boolean> {
  const stores: Array<Storage | undefined> = [
    typeof localStorage !== "undefined" ? localStorage : undefined,
    typeof sessionStorage !== "undefined" ? sessionStorage : undefined,
  ];
  for (const store of stores) {
    if (!store) continue;
    try {
      const raw = store.getItem(storageKey);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "boolean") out[k] = v;
      }
      return capRecordLru(out, MAX_DOCK_AGENT_ENTRIES);
    } catch {
      // try fallback store
    }
  }
  return {};
}

function writeSessionBoolMap(storageKey: string, map: Record<string, boolean>): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (Object.keys(map).length === 0) {
      sessionStorage.removeItem(storageKey);
    } else {
      sessionStorage.setItem(storageKey, JSON.stringify(map));
    }
  } catch {
    // ignore private-mode or quota errors
  }
}

function writePersistentBoolMap(storageKey: string, map: Record<string, boolean>): void {
  const stores: Array<Storage | undefined> = [
    typeof localStorage !== "undefined" ? localStorage : undefined,
    typeof sessionStorage !== "undefined" ? sessionStorage : undefined,
  ];
  for (const store of stores) {
    if (!store) continue;
    try {
      if (Object.keys(map).length === 0) {
        store.removeItem(storageKey);
      } else {
        store.setItem(storageKey, JSON.stringify(map));
      }
    } catch {
      // ignore private-mode or quota errors
    }
  }
}

/** Builds a collision-free composite `${hostId}:${spaceId}` key for persistent floating tuck state. */
export function makeFloatingDockSpaceKey(
  hostId: string | null | undefined,
  spaceOrPortalId: string | null | undefined,
): string | null {
  const sid = spaceOrPortalId?.trim();
  if (!sid) return null;
  const hid = hostId?.trim();
  return hid ? `${hid}:${sid}` : sid;
}

let dockPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDockPersistState: FloatingDockState | null = null;
let lastDockPersistAt = 0;

function writeDockPrefsNow(state: FloatingDockState): void {
  writeSessionBoolMap(FLOATING_DOCK_STORAGE_KEY, state.tuckedByAgent);
  writeSessionBoolMap(FLOATING_DOCK_PINNED_STORAGE_KEY, state.pinnedOpenByAgent);
  writePersistentBoolMap(FLOATING_DOCK_SPACE_TUCKED_STORAGE_KEY, state.tuckedBySpace ?? {});
}

/** Flushes any coalesced floating dock sessionStorage write immediately (also invoked on pagehide/beforeunload). */
export function flushFloatingDockPersistNow(): void {
  if (dockPersistTimer !== null) {
    clearTimeout(dockPersistTimer);
    dockPersistTimer = null;
  }
  const next = pendingDockPersistState;
  pendingDockPersistState = null;
  if (!next) return;
  lastDockPersistAt = Date.now();
  writeDockPrefsNow(next);
}

function persistDockPrefs(state: FloatingDockState): void {
  if (typeof sessionStorage === "undefined" && typeof localStorage === "undefined") return;
  const now = Date.now();
  if (
    dockPersistTimer === null &&
    (lastDockPersistAt === 0 || now - lastDockPersistAt >= FLOATING_DOCK_PERSIST_COALESCE_MS)
  ) {
    // Leading edge: persist immediately on first toggle after idle so single-call storage checks stay synchronous.
    lastDockPersistAt = now;
    pendingDockPersistState = null;
    writeDockPrefsNow(state);
    return;
  }
  // Trailing edge: coalesce rapid dock toggles within the 120ms window into a single sessionStorage write.
  pendingDockPersistState = state;
  if (dockPersistTimer === null) {
    const remaining = Math.max(1, FLOATING_DOCK_PERSIST_COALESCE_MS - (now - lastDockPersistAt));
    dockPersistTimer = setTimeout(() => {
      dockPersistTimer = null;
      flushFloatingDockPersistNow();
    }, remaining);
    if (
      typeof dockPersistTimer === "object" &&
      dockPersistTimer !== null &&
      "unref" in dockPersistTimer &&
      typeof (dockPersistTimer as { unref?: () => void }).unref === "function"
    ) {
      (dockPersistTimer as { unref: () => void }).unref();
    }
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushFloatingDockPersistNow);
  window.addEventListener("beforeunload", flushFloatingDockPersistNow);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushFloatingDockPersistNow();
  });
}

/**
 * Computes the vertical clearance offset (in px, applied via `--aib-pip-clear-y`) so
 * `SessionPortalPiP` sits cleanly below `AiBrowserFloatingPiP` with zero pixel collision
 * when both overlay layers are active on the same agent.
 */
export function computeSecondaryOverlayOffsetPx(
  layer: FloatingOverlayLayer | null | undefined,
): number {
  if (!layer) return 0;
  if (layer.aiBrowserCount <= 0 || layer.portalCount <= 0) return 0;
  const effectiveAibHeight = layer.aiBrowserExpanded
    ? Math.max(AIB_PIP_COLLAPSED_HEIGHT_PX, Math.round(layer.aiBrowserHeight || 0))
    : AIB_PIP_COLLAPSED_HEIGHT_PX;
  const aibTopInPaneBody = AIB_PIP_TOP_IN_MAIN_PX - PANE_HEAD_HEIGHT_PX;
  const neededTopInPaneBody = aibTopInPaneBody + effectiveAibHeight + SECONDARY_OVERLAY_GAP_PX;
  return Math.max(0, neededTopInPaneBody - SESSION_PORTAL_BASE_TOP_PX);
}

function isAgentLayerTucked(
  state: Pick<FloatingDockState, "tuckedByAgent" | "tuckedBySpace" | "spaceKeysByAgent">,
  key: string,
): boolean {
  if (state.tuckedByAgent[key]) return true;
  const trackedSpaces = state.spaceKeysByAgent?.[key];
  if (!trackedSpaces?.length || !state.tuckedBySpace) return false;
  return trackedSpaces.some((sk) => Boolean(state.tuckedBySpace?.[sk]));
}

/** The AI browser floats at the workspace edge, even when its agent is in the other split. */
export function sharedDockOffset(
  state: Pick<FloatingDockState, "layersByAgent" | "tuckedByAgent" | "tuckedBySpace" | "spaceKeysByAgent">,
  key: string,
): number {
  if (isAgentLayerTucked(state, key)) return 0;
  const portalCount = state.layersByAgent[key]?.portalCount;
  if (!portalCount) return 0;
  let maxOffset = 0;
  for (const [owner, layer] of Object.entries(state.layersByAgent)) {
    if (layer.aiBrowserCount > 0 && !isAgentLayerTucked(state, owner)) {
      const offset = computeSecondaryOverlayOffsetPx({ ...layer, portalCount });
      if (offset > maxOffset) maxOffset = offset;
    }
  }
  return maxOffset;
}

/**
 * Determines whether floating overlays should auto-tuck into the top-right dock capsule.
 * Never auto-tucks an urgent `agentHandoff` prompt or an overlay the user explicitly pinned open.
 */
export function shouldAutoTuckFloatingOverlays(
  layer: FloatingOverlayLayer | null | undefined,
  paneWidth?: number | null,
  opts?: { pinnedOpen?: boolean },
): boolean {
  if (!layer) return false;
  if (layer.urgentHandoff) return false;
  if (opts?.pinnedOpen) return false;
  const aiCount = Math.max(0, Math.floor(layer.aiBrowserCount));
  const portalCount = Math.max(0, Math.floor(layer.portalCount));
  const total = aiCount + portalCount;
  if (total === 0) return false;
  if (total >= MULTI_OVERLAY_AUTO_TUCK_THRESHOLD) return true;
  if (
    typeof paneWidth === "number" &&
    Number.isFinite(paneWidth) &&
    paneWidth > 0 &&
    paneWidth < NARROW_PANE_AUTO_TUCK_WIDTH_PX &&
    aiCount > 0 &&
    portalCount > 0
  ) {
    return true;
  }
  return false;
}

export const floatingDockStore = createStore<FloatingDockState>({
  tuckedByAgent: readSessionBoolMap(FLOATING_DOCK_STORAGE_KEY),
  pinnedOpenByAgent: readSessionBoolMap(FLOATING_DOCK_PINNED_STORAGE_KEY),
  layersByAgent: {},
  tuckedBySpace: readPersistentBoolMap(FLOATING_DOCK_SPACE_TUCKED_STORAGE_KEY),
});

function layersEqual(a: FloatingOverlayLayer | undefined, b: FloatingOverlayLayer): boolean {
  if (!a) return false;
  return (
    a.aiBrowserCount === b.aiBrowserCount &&
    a.aiBrowserHeight === b.aiBrowserHeight &&
    a.aiBrowserExpanded === b.aiBrowserExpanded &&
    a.portalCount === b.portalCount &&
    a.urgentHandoff === b.urgentHandoff
  );
}

function stringListEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeSpaceKeyList(spaceKeys?: readonly string[]): string[] {
  if (!spaceKeys?.length) return [];
  const out: string[] = [];
  for (const raw of spaceKeys) {
    const clean = raw?.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function clearTuckedSpacesForKeys(
  prevSpaces: Record<string, boolean> | undefined,
  keysToClear: readonly string[],
): Record<string, boolean> | undefined {
  if (!prevSpaces || keysToClear.length === 0) return prevSpaces;
  let nextSpaces: Record<string, boolean> | undefined;
  for (const sk of keysToClear) {
    if (sk in prevSpaces) {
      if (!nextSpaces) nextSpaces = { ...prevSpaces };
      delete nextSpaces[sk];
    }
  }
  return nextSpaces ?? prevSpaces;
}

function applyLayerPatch(
  rawAgentKey: string | null | undefined,
  patch: Partial<FloatingOverlayLayer>,
  paneWidth?: number | null,
  spaceKeys?: readonly string[],
): void {
  const key = normalizeDockKey(rawAgentKey);
  const prev = floatingDockStore.get();
  const existing = prev.layersByAgent[key] ?? EMPTY_LAYER;
  const nextLayer: FloatingOverlayLayer = {
    aiBrowserCount: Math.max(0, patch.aiBrowserCount ?? existing.aiBrowserCount),
    aiBrowserHeight: Math.max(0, Math.round(patch.aiBrowserHeight ?? existing.aiBrowserHeight)),
    aiBrowserExpanded: patch.aiBrowserExpanded ?? existing.aiBrowserExpanded,
    portalCount: Math.max(0, patch.portalCount ?? existing.portalCount),
    urgentHandoff: patch.urgentHandoff ?? existing.urgentHandoff,
  };

  const isEmpty = nextLayer.aiBrowserCount === 0 && nextLayer.portalCount === 0;
  const nextLayers = { ...prev.layersByAgent };
  if (isEmpty) {
    if (!(key in nextLayers)) return;
    delete nextLayers[key];
    let nextSpaceKeysByAgent = prev.spaceKeysByAgent;
    if (prev.spaceKeysByAgent && key in prev.spaceKeysByAgent) {
      nextSpaceKeysByAgent = { ...prev.spaceKeysByAgent };
      delete nextSpaceKeysByAgent[key];
    }
    floatingDockStore.set({
      ...prev,
      layersByAgent: nextLayers,
      ...(nextSpaceKeysByAgent !== prev.spaceKeysByAgent ? { spaceKeysByAgent: nextSpaceKeysByAgent } : {}),
    });
    return;
  }

  let nextSpaceKeysByAgent = prev.spaceKeysByAgent;
  const effectiveSpaceKeys =
    spaceKeys !== undefined ? normalizeSpaceKeyList(spaceKeys) : (prev.spaceKeysByAgent?.[key] ?? []);
  if (spaceKeys !== undefined && !stringListEqual(prev.spaceKeysByAgent?.[key], effectiveSpaceKeys)) {
    nextSpaceKeysByAgent = setLruEntry(
      prev.spaceKeysByAgent ?? {},
      key,
      effectiveSpaceKeys,
      MAX_DOCK_AGENT_ENTRIES,
    );
  }

  let nextTucked = prev.tuckedByAgent;
  let nextTuckedSpaces = prev.tuckedBySpace;
  const hasExplicitTuck = key in prev.tuckedByAgent;
  const pinnedOpen = Boolean(prev.pinnedOpenByAgent[key]);
  const hasAnyTuckedForLayer = Boolean(
    prev.tuckedByAgent[key] ||
      (prev.tuckedBySpace && effectiveSpaceKeys.some((sk) => Boolean(prev.tuckedBySpace?.[sk]))),
  );

  if (nextLayer.urgentHandoff && !existing.urgentHandoff && hasAnyTuckedForLayer) {
    // Urgent agentHandoff surfaces immediately across both per-agent and per-space tuck maps.
    if (prev.tuckedByAgent[key]) {
      nextTucked = setLruEntry(prev.tuckedByAgent, key, false, MAX_DOCK_AGENT_ENTRIES);
    }
    if (effectiveSpaceKeys.length > 0) {
      nextTuckedSpaces = clearTuckedSpacesForKeys(prev.tuckedBySpace, effectiveSpaceKeys);
    }
  } else if (
    !hasExplicitTuck &&
    shouldAutoTuckFloatingOverlays(nextLayer, paneWidth, { pinnedOpen })
  ) {
    nextTucked = setLruEntry(prev.tuckedByAgent, key, true, MAX_DOCK_AGENT_ENTRIES);
  }

  if (
    layersEqual(prev.layersByAgent[key], nextLayer) &&
    nextTucked === prev.tuckedByAgent &&
    nextTuckedSpaces === prev.tuckedBySpace &&
    nextSpaceKeysByAgent === prev.spaceKeysByAgent
  ) {
    return;
  }

  const boundedLayers = setLruEntry(nextLayers, key, nextLayer, MAX_DOCK_AGENT_ENTRIES);
  const nextState: FloatingDockState = {
    ...prev,
    layersByAgent: boundedLayers,
    tuckedByAgent: nextTucked,
    ...(nextTuckedSpaces !== prev.tuckedBySpace ? { tuckedBySpace: nextTuckedSpaces } : {}),
    ...(nextSpaceKeysByAgent !== prev.spaceKeysByAgent ? { spaceKeysByAgent: nextSpaceKeysByAgent } : {}),
  };
  floatingDockStore.set(nextState);
  if (nextTucked !== prev.tuckedByAgent || nextTuckedSpaces !== prev.tuckedBySpace) {
    persistDockPrefs(nextState);
  }
}

/** Registers or updates the active AI Browser / Computer Use floating layer for an agent. */
export function updateFloatingAiBrowserLayer(
  agentKey: string | null | undefined,
  info: {
    count: number;
    height: number;
    expanded: boolean;
    urgentHandoff: boolean;
    paneWidth?: number | null;
    spaceKeys?: readonly string[];
  },
): void {
  applyLayerPatch(
    agentKey,
    {
      aiBrowserCount: info.count,
      aiBrowserHeight: info.count > 0 ? info.height : 0,
      aiBrowserExpanded: info.count > 0 && info.expanded,
      urgentHandoff: info.count > 0 && info.urgentHandoff,
    },
    info.paneWidth,
    info.count > 0 ? info.spaceKeys : [],
  );
}

/** Clears the AI Browser layer slice when unmounted or switched away from an agent. */
export function clearFloatingAiBrowserLayer(agentKey: string | null | undefined): void {
  applyLayerPatch(agentKey, {
    aiBrowserCount: 0,
    aiBrowserHeight: 0,
    aiBrowserExpanded: false,
    urgentHandoff: false,
  });
}

/** Registers or updates the active SessionPortalPiP floating layer for an agent. */
export function updateFloatingPortalLayer(
  agentKey: string | null | undefined,
  info: {
    count: number;
    paneWidth?: number | null;
  },
): void {
  applyLayerPatch(
    agentKey,
    {
      portalCount: info.count,
    },
    info.paneWidth,
  );
}

/** Clears the SessionPortalPiP layer slice when unmounted or switched away from an agent. */
export function clearFloatingPortalLayer(agentKey: string | null | undefined): void {
  applyLayerPatch(agentKey, {
    portalCount: 0,
  });
}

/** Explicitly tucks or expands floating overlays for a single agent and persists preference. */
export function setAgentFloatingTucked(
  agentKey: string | null | undefined,
  tucked: boolean,
): void {
  const key = normalizeDockKey(agentKey);
  const prev = floatingDockStore.get();
  const nextTucked = setLruEntry(prev.tuckedByAgent, key, tucked, MAX_DOCK_AGENT_ENTRIES);
  let nextPinned: Record<string, boolean>;
  let nextSpaces = prev.tuckedBySpace;
  if (tucked) {
    nextPinned = { ...prev.pinnedOpenByAgent };
    delete nextPinned[key];
    capRecordLru(nextPinned, MAX_DOCK_AGENT_ENTRIES);
  } else {
    nextPinned = setLruEntry(prev.pinnedOpenByAgent, key, true, MAX_DOCK_AGENT_ENTRIES);
    const ownedSpaces = prev.spaceKeysByAgent?.[key] ?? [];
    if (ownedSpaces.length > 0) {
      nextSpaces = clearTuckedSpacesForKeys(prev.tuckedBySpace, ownedSpaces);
    } else if (key === FLOATING_DOCK_WORKSPACE_KEY && prev.tuckedBySpace) {
      // Clear unowned workspace space tucks without clobbering spaces explicitly bound to another agent.
      const claimedByOther = new Set<string>();
      for (const [owner, list] of Object.entries(prev.spaceKeysByAgent ?? {})) {
        if (owner === key) continue;
        for (const sk of list) claimedByOther.add(sk);
      }
      const unowned = Object.keys(prev.tuckedBySpace).filter((sk) => !claimedByOther.has(sk));
      nextSpaces = clearTuckedSpacesForKeys(prev.tuckedBySpace, unowned);
    }
  }
  const nextState: FloatingDockState = {
    ...prev,
    tuckedByAgent: nextTucked,
    pinnedOpenByAgent: nextPinned,
    ...(nextSpaces !== prev.tuckedBySpace ? { tuckedBySpace: nextSpaces } : {}),
  };
  floatingDockStore.set(nextState);
  persistDockPrefs(nextState);
}

/** Toggles tuck/expand state for a single agent's floating overlays in 1 click (honors per-space tucks). */
export function toggleTuck(agentKey: string | null | undefined): boolean {
  const key = normalizeDockKey(agentKey);
  const currentlyTucked = selectFloatingOverlaySummary(floatingDockStore.get(), key).tucked;
  const nextVal = !currentlyTucked;
  setAgentFloatingTucked(key, nextVal);
  return nextVal;
}

/** Persists explicit user tuck/untuck intent for a specific `${hostId}:${spaceId}` floating surface. */
export function setSpaceFloatingTucked(
  spaceKey: string | null | undefined,
  tucked: boolean,
  agentKey?: string | null,
): void {
  const key = spaceKey?.trim();
  if (!key) return;
  const prev = floatingDockStore.get();
  const prevSpaces = prev.tuckedBySpace ?? {};
  let nextSpaces: Record<string, boolean>;
  if (tucked) {
    nextSpaces = setLruEntry(prevSpaces, key, true, MAX_DOCK_AGENT_ENTRIES);
  } else {
    if (!(key in prevSpaces)) return;
    nextSpaces = { ...prevSpaces };
    delete nextSpaces[key];
  }
  let nextSpaceKeysByAgent = prev.spaceKeysByAgent;
  if (tucked && agentKey !== undefined) {
    const normalizedAgent = normalizeDockKey(agentKey);
    const existingList = prev.spaceKeysByAgent?.[normalizedAgent] ?? [];
    if (!existingList.includes(key)) {
      nextSpaceKeysByAgent = setLruEntry(
        prev.spaceKeysByAgent ?? {},
        normalizedAgent,
        [...existingList, key],
        MAX_DOCK_AGENT_ENTRIES,
      );
    }
  }
  const nextState: FloatingDockState = {
    ...prev,
    tuckedBySpace: nextSpaces,
    ...(nextSpaceKeysByAgent !== prev.spaceKeysByAgent ? { spaceKeysByAgent: nextSpaceKeysByAgent } : {}),
  };
  floatingDockStore.set(nextState);
  persistDockPrefs(nextState);
}

/** Checks whether a specific `${hostId}:${spaceId}` surface has been explicitly tucked by the user. */
export function isSpaceFloatingTucked(
  state: FloatingDockState,
  spaceKey: string | null | undefined,
): boolean {
  const key = spaceKey?.trim();
  if (!key) return false;
  return Boolean(state.tuckedBySpace?.[key]);
}

/** Returns true when ANY agent layer or explicit per-space floating surface is currently tucked. */
export function hasAnyTuckedFloatingSurface(state: FloatingDockState): boolean {
  if (Object.values(state.tuckedByAgent).some(Boolean)) return true;
  return Object.values(state.tuckedBySpace ?? {}).some(Boolean);
}

/** Tucks all active floating overlays across every tracked agent (and optional space keys) off the canvas in 1 click. */
export function tuckAll(spaceKeys?: readonly string[]): void {
  const prev = floatingDockStore.get();
  const keys = new Set<string>([
    ...Object.keys(prev.layersByAgent),
    ...Object.keys(prev.tuckedByAgent),
  ]);
  if (keys.size === 0) keys.add(FLOATING_DOCK_WORKSPACE_KEY);
  const nextTucked: Record<string, boolean> = { ...prev.tuckedByAgent };
  const nextPinned: Record<string, boolean> = { ...prev.pinnedOpenByAgent };
  const nextSpaces: Record<string, boolean> = { ...(prev.tuckedBySpace ?? {}) };
  for (const k of keys) {
    nextTucked[k] = true;
    delete nextPinned[k];
  }
  if (spaceKeys) {
    for (const sk of spaceKeys) {
      const clean = sk?.trim();
      if (clean) nextSpaces[clean] = true;
    }
  }
  capRecordLru(nextTucked, MAX_DOCK_AGENT_ENTRIES);
  capRecordLru(nextPinned, MAX_DOCK_AGENT_ENTRIES);
  capRecordLru(nextSpaces, MAX_DOCK_AGENT_ENTRIES);
  const nextState: FloatingDockState = {
    ...prev,
    tuckedByAgent: nextTucked,
    pinnedOpenByAgent: nextPinned,
    tuckedBySpace: nextSpaces,
  };
  floatingDockStore.set(nextState);
  persistDockPrefs(nextState);
}

/** Expands all tracked floating overlays across every agent and space and pins them open. */
export function expandAll(): void {
  const prev = floatingDockStore.get();
  const keys = new Set<string>([
    ...Object.keys(prev.layersByAgent),
    ...Object.keys(prev.tuckedByAgent),
  ]);
  const nextTucked: Record<string, boolean> = { ...prev.tuckedByAgent };
  const nextPinned: Record<string, boolean> = { ...prev.pinnedOpenByAgent };
  for (const k of keys) {
    nextTucked[k] = false;
    nextPinned[k] = true;
  }
  capRecordLru(nextTucked, MAX_DOCK_AGENT_ENTRIES);
  capRecordLru(nextPinned, MAX_DOCK_AGENT_ENTRIES);
  const nextState: FloatingDockState = {
    ...prev,
    tuckedByAgent: nextTucked,
    pinnedOpenByAgent: nextPinned,
    tuckedBySpace: {},
  };
  floatingDockStore.set(nextState);
  persistDockPrefs(nextState);
}

const summaryCache = new WeakMap<FloatingDockState, Map<string, FloatingOverlaySummary>>();

/**
 * Computes a complete overlay summary for a given agent key.
 * Memoized per `(state, normalizedKey)` so React 19 `useSyncExternalStore` selectors
 * always observe referentially stable snapshots (`Object.is(prev, next) === true`).
 */
export function selectFloatingOverlaySummary(
  state: FloatingDockState,
  agentKey: string | null | undefined,
): FloatingOverlaySummary {
  const key = normalizeDockKey(agentKey);
  let byKey = summaryCache.get(state);
  const cached = byKey?.get(key);
  if (cached) return cached;
  const layer = state.layersByAgent[key] ?? EMPTY_LAYER;
  const totalCount = layer.aiBrowserCount + layer.portalCount;
  const tucked = isAgentLayerTucked(state, key);
  const summary: FloatingOverlaySummary = {
    agentKey: key,
    aiBrowserCount: layer.aiBrowserCount,
    portalCount: layer.portalCount,
    totalCount,
    tucked,
    urgentHandoff: layer.urgentHandoff,
    secondaryOffsetPx: tucked ? 0 : computeSecondaryOverlayOffsetPx(layer),
  };
  if (!byKey) {
    byKey = new Map();
    summaryCache.set(state, byKey);
  }
  byKey.set(key, summary);
  return summary;
}

/** Total simultaneous floating overlays across all active agents. */
export function countTotalActiveFloatingOverlays(state: FloatingDockState): number {
  let sum = 0;
  for (const layer of Object.values(state.layersByAgent)) {
    sum += Math.max(0, layer.aiBrowserCount) + Math.max(0, layer.portalCount);
  }
  return sum;
}

/** Re-reads persisted tuck/pin preferences from `sessionStorage` (useful for hydration & tests). */
export function hydrateFloatingDockFromStorage(): void {
  if (dockPersistTimer !== null) {
    clearTimeout(dockPersistTimer);
    dockPersistTimer = null;
  }
  pendingDockPersistState = null;
  lastDockPersistAt = 0;
  const prev = floatingDockStore.get();
  floatingDockStore.set({
    ...prev,
    tuckedByAgent: readSessionBoolMap(FLOATING_DOCK_STORAGE_KEY),
    pinnedOpenByAgent: readSessionBoolMap(FLOATING_DOCK_PINNED_STORAGE_KEY),
    tuckedBySpace: readPersistentBoolMap(FLOATING_DOCK_SPACE_TUCKED_STORAGE_KEY),
  });
}

export const CLIENT_FALLBACK_TODO_MAX_ENTRIES = 64;

export interface ClientFallbackTodoState {
  byAgent: Record<string, AgentTodoList>;
  sessionByAgent: Record<string, string>;
}

export const clientFallbackTodoStore = createStore<ClientFallbackTodoState>({
  byAgent: {},
  sessionByAgent: {},
});

/** Structural equality check preventing redundant store notifications on unchanged Todo lists. */
export function areAgentTodoListsEqual(
  a: AgentTodoList | null | undefined,
  b: AgentTodoList | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.source !== b.source ||
    a.harness !== b.harness ||
    a.updatedAt !== b.updatedAt ||
    a.summary.total !== b.summary.total ||
    a.summary.completed !== b.summary.completed ||
    a.summary.inProgress !== b.summary.inProgress ||
    a.summary.pending !== b.summary.pending ||
    a.items.length !== b.items.length
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const ia = a.items[i]!;
    const ib = b.items[i]!;
    if (
      ia.id !== ib.id ||
      ia.content !== ib.content ||
      ia.status !== ib.status ||
      ia.priority !== ib.priority ||
      ia.activeForm !== ib.activeForm
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Binds an agent's fallback Todo cache to its current `sessionKey`, clearing stale Todo lists
 * immediately whenever a terminal restarts, exits to shell, or launches a fresh agent session.
 */
export function syncClientFallbackTodoScope(
  agentKey: string | null | undefined,
  sessionKey: string | null | undefined,
): void {
  const key = agentKey?.trim();
  if (!key) return;
  const scope = sessionKey?.trim() ?? "";
  const state = clientFallbackTodoStore.get();
  const prevScope = state.sessionByAgent[key] ?? "";
  if (prevScope === scope) {
    if (!scope && state.byAgent[key]) {
      const nextByAgent = { ...state.byAgent };
      delete nextByAgent[key];
      clientFallbackTodoStore.set({ ...state, byAgent: nextByAgent });
    }
    return;
  }
  const nextByAgent = { ...state.byAgent };
  delete nextByAgent[key];
  let nextSessionByAgent: Record<string, string>;
  if (scope) {
    nextSessionByAgent = setLruEntry(state.sessionByAgent, key, scope, MAX_DOCK_AGENT_ENTRIES);
  } else {
    nextSessionByAgent = { ...state.sessionByAgent };
    delete nextSessionByAgent[key];
  }
  clientFallbackTodoStore.set({
    byAgent: nextByAgent,
    sessionByAgent: nextSessionByAgent,
  });
}

/** Explicitly clears any cached fallback Todo list and session binding for `agentKey`. */
export function clearClientFallbackTodoList(agentKey: string | null | undefined): void {
  const key = agentKey?.trim();
  if (!key) return;
  const state = clientFallbackTodoStore.get();
  if (!(key in state.byAgent) && !(key in state.sessionByAgent)) return;
  const nextByAgent = { ...state.byAgent };
  const nextSessionByAgent = { ...state.sessionByAgent };
  delete nextByAgent[key];
  delete nextSessionByAgent[key];
  clientFallbackTodoStore.set({
    byAgent: nextByAgent,
    sessionByAgent: nextSessionByAgent,
  });
}

/**
 * Selects the cached client fallback Todo list for `agentKey`, enforcing `sessionKey`, shell/exit,
 * and harness isolation so stale Todo entries from a previous session never bleed across terminal
 * restarts, exits to shell, or harness swaps (even before the new agent has a bound `sessionKey`).
 */
export function selectClientFallbackTodoForAgent(
  state: ClientFallbackTodoState,
  agentKey: string | null | undefined,
  sessionKey?: string | null,
  opts?: { harness?: string | null; isShell?: boolean; exitedToShell?: boolean },
): AgentTodoList | null {
  if (opts?.isShell || opts?.exitedToShell) return null;
  const key = agentKey?.trim();
  if (!key) return null;
  const entry = state.byAgent[key];
  if (!entry) return null;
  const boundScope = state.sessionByAgent[key];
  const targetScope = sessionKey?.trim() ?? "";
  if (boundScope && boundScope !== targetScope) return null;
  const targetHarness = opts?.harness?.trim().toLowerCase();
  const entryHarness = entry.harness?.trim().toLowerCase();
  if (targetHarness && entryHarness && entryHarness !== "unknown" && entryHarness !== targetHarness) {
    return null;
  }
  return entry;
}

/**
 * Publishes the live ChatUI-extracted Todo list for an agent so the pane header capsule
 * (`InstanceRuntimePopover`) and bottom docked tray (`ChatRuntimePinBar`) stay in exact sync.
 */
export function publishClientFallbackTodoList(
  agentKey: string | null | undefined,
  todoList: AgentTodoList | null | undefined,
  sessionKey?: string | null,
): void {
  const key = agentKey?.trim();
  if (!key) return;
  if (sessionKey !== undefined) {
    syncClientFallbackTodoScope(key, sessionKey);
  }
  const state = clientFallbackTodoStore.get();
  const prev = state.byAgent;
  const existing = prev[key];
  const hasTimestampedClear = Boolean(
    todoList && todoList.items.length === 0 && Number.isFinite(todoList.updatedAt) && todoList.updatedAt > 0,
  );
  if (!todoList || (todoList.items.length === 0 && !hasTimestampedClear)) {
    if (!existing) return;
    const next = { ...prev };
    delete next[key];
    clientFallbackTodoStore.set({ ...state, byAgent: next });
    return;
  }
  if (areAgentTodoListsEqual(existing, todoList)) return;
  const next: Record<string, AgentTodoList> = { ...prev };
  if (key in next) delete next[key];
  next[key] = todoList;
  const nextSessionByAgent = { ...state.sessionByAgent };
  const keys = Object.keys(next);
  let excess = keys.length - CLIENT_FALLBACK_TODO_MAX_ENTRIES;
  for (let i = 0; i < keys.length && excess > 0; i += 1) {
    const oldest = keys[i]!;
    if (oldest === key) continue;
    delete next[oldest];
    delete nextSessionByAgent[oldest];
    excess -= 1;
  }
  capRecordLru(nextSessionByAgent, MAX_DOCK_AGENT_ENTRIES, key);
  clientFallbackTodoStore.set({ byAgent: next, sessionByAgent: nextSessionByAgent });
}

/**
 * Reconciles live RPC, agent snapshot, and client-stream fallback Todo lists deterministically
 * so the header capsule and bottom tray never disagree (e.g. `0/5` vs `1/5`) and explicit
 * empty clears (`items: []` with `updatedAt > 0`) are never resurrected by stale snapshots
 * (including when both share the exact same `updatedAt` timestamp).
 * Priority: freshest positive `updatedAt`; when positive timestamps tie, explicit empty clear
 * (`items.length === 0`) beats stale non-empty lists and higher completed then in-progress count
 * wins among non-empty lists; final tie-breaker preserves caller order.
 */
export function reconcileAgentTodoList(
  ...candidates: Array<AgentTodoList | null | undefined>
): AgentTodoList | null {
  let best: AgentTodoList | null = null;
  for (const cand of candidates) {
    if (!cand || !Array.isArray(cand.items)) continue;
    const candTs = Number.isFinite(cand.updatedAt) ? cand.updatedAt : 0;
    if (cand.items.length === 0 && candTs <= 0) continue;
    if (!best) {
      best = cand;
      continue;
    }
    const bestTs = Number.isFinite(best.updatedAt) ? best.updatedAt : 0;
    if (candTs > 0 && bestTs > 0 && candTs !== bestTs) {
      if (candTs > bestTs) best = cand;
      continue;
    }
    if (candTs > 0 && bestTs <= 0) {
      best = cand;
      continue;
    }
    if (bestTs > 0 && candTs <= 0) {
      continue;
    }
    if (cand.items.length === 0 || best.items.length === 0) {
      // Same positive timestamp: an explicit empty clear (`items: []`, e.g. from `TodoWrite([])`,
      // `todo clear`, or Antigravity `CHECKPOINT`/`user_message` retirement) MUST beat a stale
      // non-empty list at the exact same `updatedAt` (untimestamped empties were filtered above).
      if (candTs > 0 && bestTs > 0) {
        if (cand.items.length === 0 && best.items.length > 0) best = cand;
      } else if (cand.items.length > best.items.length) {
        best = cand;
      }
      continue;
    }
    // Same timestamp (or both lack timestamps): prefer strictly more progressed state.
    if (cand.summary.completed !== best.summary.completed) {
      if (cand.summary.completed > best.summary.completed) best = cand;
      continue;
    }
    if (cand.summary.inProgress !== best.summary.inProgress) {
      if (cand.summary.inProgress > best.summary.inProgress) best = cand;
      continue;
    }
  }
  return best;
}

/** Resets in-memory and sessionStorage floating dock state cleanly for unit tests. */
export function resetFloatingDockForTest(): void {
  if (dockPersistTimer !== null) {
    clearTimeout(dockPersistTimer);
    dockPersistTimer = null;
  }
  pendingDockPersistState = null;
  lastDockPersistAt = 0;
  const empty: FloatingDockState = {
    tuckedByAgent: {},
    pinnedOpenByAgent: {},
    layersByAgent: {},
  };
  floatingDockStore.set(empty);
  clientFallbackTodoStore.set({ byAgent: {}, sessionByAgent: {} });
  writeDockPrefsNow(empty);
}
