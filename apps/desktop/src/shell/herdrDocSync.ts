import { useEffect } from "react";
import type { Agent, Device, HerdrDoc, HerdrDocNode, SpaceInfo } from "@herdr-pocket/protocol";
import { isTauri } from "../lib/bridge";
import { ensureLocalHostDeviceId, localHostIdStore } from "../lib/fonts";
import { native } from "../lib/native";
import { rpcCall } from "../lib/relay";
import { allAgents, liveStore } from "../lib/store";
import { extractHostHerdrDoc } from "./herdrDoc";
import { isInteractiveResizeActive, onInteractiveResizeSettled } from "./splitMotion";
import {
  focusedLeafOfTab,
  openAgentTab,
  onLastAgentPaneClosed,
  reconcileHostHerdrDoc,
  refreshHostDocSpaceNames,
  shellStore,
  splitTabPane,
  tabLeaves,
  type AgentPaneMode,
  type ShellState,
  type SplitDirection,
} from "./shellStore";

export interface HerdrDocGetResponse {
  value: HerdrDoc | null;
  version: number;
}

export interface HerdrDocSetResponse {
  ok: boolean;
  conflict?: boolean;
  value?: HerdrDoc | null;
  version: number;
}

export interface HerdrDocTransport {
  getDoc: (hostId: string) => Promise<HerdrDocGetResponse | null>;
  setDoc: (hostId: string, value: HerdrDoc, version: number) => Promise<HerdrDocSetResponse>;
  getAgents: () => Record<string, Agent[]>;
  getSpaces: () => Record<string, SpaceInfo[]>;
  getDevices: () => Record<string, Device>;
  getLocalHostId?: () => string | null;
}

interface HostSlot {
  closed: Set<string>;
  version: number;
  baseDoc: HerdrDoc | null;
  lastSyncedJson: string;
  lastLocalJson: string;
  readSucceeded: boolean;
  inflight: boolean;
  dirty: boolean;
  blocked: boolean;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

export interface PendingSplitPlacement {
  terminalId: string;
  agentKey: string;
  targetTabId: string;
  targetDocTabId?: string;
  anchorPaneId?: string | null;
  direction: SplitDirection;
  createdAt?: number;
}

interface StoredPendingSplit extends Omit<PendingSplitPlacement, "createdAt"> {
  createdAt: number;
}

export interface PendingTabPlacement {
  terminalId: string;
  agentKey: string;
  docSpaceId?: string;
  docSpaceName?: string;
  docTabId?: string;
  mode?: AgentPaneMode;
  createdAt?: number;
}

interface StoredPendingTab extends Omit<PendingTabPlacement, "createdAt"> {
  createdAt: number;
}

/** Safety ceiling (ms) for unreconciled pending placements if a doc never syncs back. */
const PENDING_PLACEMENT_BACKSTOP_MS = 30_000;
const MAX_PENDING_PLACEMENTS_PER_HOST = 32;
const pendingSplits = new Map<string, Map<string, StoredPendingSplit>>();
const pendingTabs = new Map<string, Map<string, StoredPendingTab>>();

function docNodeHas(node: HerdrDocNode | undefined | null, pred: (n: HerdrDocNode) => boolean): boolean {
  if (!node || typeof node !== "object") return false;
  if (pred(node)) return true;
  return Array.isArray(node.children) && node.children.some((c) => docNodeHas(c, pred));
}

function docContainsTerminal(doc: HerdrDoc, terminalId: string): boolean {
  const clean = terminalId.trim();
  return Boolean(clean && (doc.spaces ?? []).some((s) => (s.tabs ?? []).some((t) => docNodeHas(t.root, (n) => typeof n.content?.terminal === "string" && n.content.terminal.trim() === clean))));
}

/** True only when `doc` already places `pending.terminalId` inside its intended target split tab. */
function docContainsPendingSplitInTarget(doc: HerdrDoc, pending: StoredPendingSplit): boolean {
  const clean = pending.terminalId.trim();
  if (!clean) return false;
  return (doc.spaces ?? []).some((s) =>
    (s.tabs ?? []).some((t) =>
      ((pending.targetDocTabId && t.id === pending.targetDocTabId) || (pending.anchorPaneId && docNodeHas(t.root, (n) => n.id === pending.anchorPaneId))) &&
      docNodeHas(t.root, (n) => typeof n.content?.terminal === "string" && n.content.terminal.trim() === clean),
    ),
  );
}

function putPendingEntry<T extends { agentKey: string; createdAt: number }>(
  outer: Map<string, Map<string, T>>,
  hostId: string,
  entry: T,
): void {
  let byAgent = outer.get(hostId);
  if (!byAgent) {
    byAgent = new Map();
    outer.set(hostId, byAgent);
  }
  byAgent.delete(entry.agentKey);
  byAgent.set(entry.agentKey, entry);
  while (byAgent.size > MAX_PENDING_PLACEMENTS_PER_HOST) {
    const oldest = byAgent.keys().next().value;
    if (oldest === undefined) break;
    byAgent.delete(oldest);
  }
}

// Pending placements represent earlier open intents, not permission to undo a later user close.
onLastAgentPaneClosed((key) => {
  const host = key.split("/")[0]!;
  const hostTabs = pendingTabs.get(host);
  if (hostTabs) {
    hostTabs.delete(key);
    if (hostTabs.size === 0) pendingTabs.delete(host);
  }
  const hostSplits = pendingSplits.get(host);
  if (hostSplits) {
    hostSplits.delete(key);
    if (hostSplits.size === 0) pendingSplits.delete(host);
  }
});

/** Rebase a close onto an incoming revision without dropping concurrent sibling additions. */
function excludeClosed(doc: HerdrDoc, closed: ReadonlySet<string>): HerdrDoc {
  if (!closed.size) return doc;
  let changed = false;
  const prune = (node: HerdrDocNode): HerdrDocNode | null => {
    const id = node?.content?.terminal;
    if (typeof id === "string" && closed.has(id.trim())) {
      changed = true;
      return null;
    }
    if (!node?.children) return node;
    const children = node.children.map(prune).filter((n): n is HerdrDocNode => n !== null);
    if (children.every((n, i) => n === node.children![i]) && children.length === node.children.length) return node;
    if (!children.length) return null;
    if (children.length === 1 && node.type !== "stack") return children[0]!;
    return { ...node, children };
  };
  const spaces = doc.spaces.map((space) => ({
    ...space,
    tabs: (space.tabs ?? []).flatMap((tab) => {
      const root = prune(tab.root);
      return root ? [{ ...tab, root }] : [];
    }),
  }));
  return changed ? { ...doc, spaces } : doc;
}

/** Records a fallback split about to be created so an immediate CAS conflict/doc pull cannot revert it to a standalone tab. */
export function registerPendingSplitPlacement(hostId: string, placement: PendingSplitPlacement): void {
  putPendingEntry(pendingSplits, hostId, {
    ...placement,
    createdAt: placement.createdAt ?? Date.now(),
  });
}

export function clearPendingSplitPlacements(): void {
  pendingSplits.clear();
}

/** Records a newly created standalone terminal/agent tab so an immediate in-flight doc pull or CAS conflict cannot yank it away. */
export function registerPendingTabPlacement(hostId: string, placement: PendingTabPlacement): void {
  putPendingEntry(pendingTabs, hostId, {
    ...placement,
    createdAt: placement.createdAt ?? Date.now(),
  });
}

export function clearPendingTabPlacements(): void {
  pendingTabs.clear();
}

/** Returns the set of pending newly created agent keys for `hostId` that doc reconciliation must preserve atomically. */
export function getPendingTabAgentKeys(hostId: string, now = Date.now()): ReadonlySet<string> {
  const hostTabs = pendingTabs.get(hostId);
  if (!hostTabs || hostTabs.size === 0) return new Set();
  const active = new Set<string>();
  for (const [key, entry] of hostTabs) {
    if (now - entry.createdAt > PENDING_PLACEMENT_BACKSTOP_MS) {
      hostTabs.delete(key);
    } else {
      active.add(key);
    }
  }
  if (hostTabs.size === 0) pendingTabs.delete(hostId);
  return active;
}

export interface HerdrDocSyncController {
  syncHost: (hostId: string, opts?: { forcePull?: boolean }) => Promise<void>;
  syncAllOnlineHosts: () => Promise<void>;
  handleShellChange: (state?: ShellState) => void;
  flushHost: (hostId: string) => Promise<void>;
  reset: () => void;
  getSlotSnapshot: (hostId: string) => {
    version: number;
    readSucceeded: boolean;
    dirty: boolean;
    blocked: boolean;
  } | null;
}

function stableDocJson(doc: HerdrDoc | null | undefined): string {
  return doc ? JSON.stringify({ spaces: doc.spaces ?? [] }) : "";
}

function defaultTransport(): HerdrDocTransport {
  return {
    async getDoc(hostId) {
      const localId = localHostIdStore.get() ?? (isTauri() ? await ensureLocalHostDeviceId() : null);
      if (isTauri() && native.available() && localId && localId === hostId) {
        const localRes = await native.localHerdrDocGet();
        if (localRes) return localRes;
      }
      return rpcCall(hostId, "herdr.doc.get", {}, 8_000).catch((err: unknown) => {
        const msg = (err as Error)?.message ?? "";
        const code = (err as { code?: string })?.code ?? "";
        if (code === "unsupported" || /unknown method|unsupported/i.test(msg)) {
          return null;
        }
        throw err;
      });
    },
    async setDoc(hostId, value, version) {
      const localId = localHostIdStore.get() ?? (isTauri() ? await ensureLocalHostDeviceId() : null);
      if (isTauri() && native.available() && localId && localId === hostId) {
        try {
          return await native.localHerdrDocSet(value, version);
        } catch {
          // Fall back to daemon RPC if direct hc doc.set failed cleanly.
        }
      }
      return rpcCall(hostId, "herdr.doc.set", { value, version }, 8_000);
    },
    getAgents: () => liveStore.get().agents,
    getSpaces: () => liveStore.get().spaces,
    getDevices: () => liveStore.get().devices,
    getLocalHostId: () => localHostIdStore.get(),
  };
}

/**
 * Latest-state CAS sync engine matching `herdr-app/src/mirror_sync.rs`:
 * pulls `"herdr-app"` docs per host into `shellStore`, debounces local layout edits,
 * pushes via CAS `version`, and reconciles cleanly on conflict.
 */
export function createHerdrDocSyncController(
  transport: HerdrDocTransport = defaultTransport(),
  debounceMs = 120,
): HerdrDocSyncController {
  const slots = new Map<string, HostSlot>();
  let reconciling = false;

  let offClose: (() => void) | undefined;
  const ensureSlot = (hostId: string): HostSlot => {
    offClose ??= onLastAgentPaneClosed((key) => {
      const sep = key.indexOf("/hc:");
      if (sep <= 0) return;
      const target = ensureSlot(key.slice(0, sep));
      target.closed.add(key.slice(sep + "/hc:".length));
    });
    let slot = slots.get(hostId);
    if (!slot) {
      slot = {
        closed: new Set(),
        version: 0,
        baseDoc: null,
        lastSyncedJson: "",
        lastLocalJson: "",
        readSucceeded: false,
        inflight: false,
        dirty: false,
        blocked: false,
        debounceTimer: null,
      };
      slots.set(hostId, slot);
    }
    return slot;
  };

  const makeAgentLookup = () => {
    const byKey = new Map<string, Agent>();
    for (const a of allAgents(transport.getAgents())) {
      byKey.set(a.key, a);
    }
    return (k: string) => byKey.get(k);
  };

  const applyInboundDoc = (hostId: string, slot: HostSlot, doc: HerdrDoc, version: number): boolean => {
    if (version < slot.version) return false;
    const json = stableDocJson(doc);
    // Explicit re-opening supersedes the close. Otherwise keep it until a read or write confirms removal.
    if (slot.closed.size) {
      for (const tab of shellStore.get().tabs) {
        for (const { content } of tabLeaves(tab)) {
          if (content.kind === "agent" && content.agentKey.startsWith(`${hostId}/hc:`)) {
            slot.closed.delete(content.agentKey.slice(`${hostId}/hc:`.length));
          }
        }
      }
    }
    const filtered = excludeClosed(doc, slot.closed);
    const needsClose = filtered !== doc;
    if (!needsClose) slot.closed.clear();
    doc = filtered;
    slot.version = version;
    slot.baseDoc = doc;
    slot.readSucceeded = true;
    const lookup = makeAgentLookup();
    const hostSpaces = transport.getSpaces()[hostId] ?? [];
    const now = Date.now();
    const protectedTabKeys = new Set<string>();
    const hostPendingTabs = pendingTabs.get(hostId);
    if (hostPendingTabs) {
      for (const [agentKey, pendingTab] of hostPendingTabs) {
        if (
          now - pendingTab.createdAt > PENDING_PLACEMENT_BACKSTOP_MS ||
          slot.closed.has(pendingTab.terminalId) ||
          docContainsTerminal(doc, pendingTab.terminalId)
        ) {
          hostPendingTabs.delete(agentKey);
        } else {
          protectedTabKeys.add(agentKey);
        }
      }
      if (hostPendingTabs.size === 0) pendingTabs.delete(hostId);
    }
    if (json !== slot.lastSyncedJson || doc.spaces.length > 0) {
      reconciling = true;
      try {
        reconcileHostHerdrDoc(hostId, doc, lookup, hostSpaces, protectedTabKeys.size > 0 ? protectedTabKeys : undefined);
      } finally {
        reconciling = false;
      }
    }

    let preservedPendingSplit = false;
    const hostPendingSplits = pendingSplits.get(hostId);
    if (hostPendingSplits) {
      for (const [agentKey, pending] of [...hostPendingSplits.entries()]) {
        if (
          now - pending.createdAt > PENDING_PLACEMENT_BACKSTOP_MS ||
          slot.closed.has(pending.terminalId) ||
          docContainsPendingSplitInTarget(doc, pending)
        ) {
          hostPendingSplits.delete(agentKey);
          continue;
        }
        const curTabs = shellStore.get().tabs;
        const targetTab =
          curTabs.find((t) => t.id === pending.targetTabId) ??
          (pending.targetDocTabId
            ? curTabs.find((t) => t.docHostId === hostId && t.docTabId === pending.targetDocTabId)
            : undefined) ??
          (pending.anchorPaneId
            ? curTabs.find((t) => tabLeaves(t).some((l) => l.id === pending.anchorPaneId))
            : undefined);
        const alreadyInTarget = Boolean(
          targetTab && tabLeaves(targetTab).some((l) => l.content.kind === "agent" && l.content.agentKey === pending.agentKey),
        );
        if (alreadyInTarget) {
          preservedPendingSplit = true;
        } else if (targetTab) {
          const anchor =
            pending.anchorPaneId && tabLeaves(targetTab).some((l) => l.id === pending.anchorPaneId)
              ? pending.anchorPaneId
              : focusedLeafOfTab(targetTab).id;
          reconciling = true;
          try {
            const paneId = splitTabPane(
              targetTab.id,
              anchor,
              pending.direction,
              { kind: "agent", agentKey: pending.agentKey, mode: "term" },
              { dedupeOtherTabs: true },
            );
            if (paneId) preservedPendingSplit = true;
          } finally {
            reconciling = false;
          }
        }
      }
      if (hostPendingSplits.size === 0) pendingSplits.delete(hostId);
    }

    let preservedPendingTab = false;
    const remainingPendingTabs = pendingTabs.get(hostId);
    if (remainingPendingTabs) {
      for (const [, pendingTab] of [...remainingPendingTabs.entries()]) {
        const curTabs = shellStore.get().tabs;
        const alreadyPresent = curTabs.some((t) =>
          (pendingTab.docTabId && t.docHostId === hostId && t.docTabId === pendingTab.docTabId) ||
          tabLeaves(t).some((l) => l.content.kind === "agent" && l.content.agentKey === pendingTab.agentKey),
        );
        if (alreadyPresent) {
          preservedPendingTab = true;
        } else {
          reconciling = true;
          try {
            openAgentTab(pendingTab.agentKey, pendingTab.mode ?? "term", {
              followSpace: true,
              lookupAgent: lookup,
              spacesMap: transport.getSpaces(),
              ...(pendingTab.docSpaceId
                ? {
                    docMeta: {
                      docHostId: hostId,
                      docSpaceId: pendingTab.docSpaceId,
                      ...(pendingTab.docSpaceName !== undefined ? { docSpaceName: pendingTab.docSpaceName } : {}),
                      ...(pendingTab.docTabId ? { docTabId: pendingTab.docTabId } : {}),
                    },
                  }
                : {}),
            });
            preservedPendingTab = true;
          } finally {
            reconciling = false;
          }
        }
      }
    }

    slot.lastSyncedJson = json;
    const postDoc = extractHostHerdrDoc(
      hostId,
      shellStore.get().tabs,
      doc,
      hostSpaces,
      lookup,
    );
    const postJson = stableDocJson(postDoc);
    slot.lastLocalJson = postJson;
    const replay = needsClose || preservedPendingSplit || preservedPendingTab;
    slot.dirty = replay && postJson !== json;
    return replay;
  };

  const flushHost = async (hostId: string): Promise<void> => {
    const slot = ensureSlot(hostId);
    if (slot.debounceTimer) {
      clearTimeout(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    if (slot.inflight || slot.blocked || !slot.readSucceeded || !slot.dirty) return;
    slot.inflight = true;
    let conflictRetries = 0;
    try {
      while (slot.dirty && !slot.blocked) {
        const lookup = makeAgentLookup();
        const nextDoc = extractHostHerdrDoc(
          hostId,
          shellStore.get().tabs,
          slot.baseDoc,
          transport.getSpaces()[hostId] ?? [],
          lookup,
        );
        const nextJson = stableDocJson(nextDoc);
        if (nextJson === slot.lastSyncedJson) {
          slot.lastLocalJson = nextJson;
          slot.dirty = false;
          break;
        }
        slot.lastLocalJson = nextJson;
        slot.dirty = false;
        const res = await transport.setDoc(hostId, nextDoc, slot.version);
        if (slots.get(hostId) !== slot) return; // reset detached this request
        if (res.ok) {
          slot.version = res.version;
          slot.baseDoc = nextDoc;
          slot.lastSyncedJson = nextJson;
          // Latest local intent may have moved (even back to the old base) while awaiting ACK.
          // A close can happen while an earlier write awaits its ACK.
          const stillClosing = excludeClosed(nextDoc, slot.closed) !== nextDoc;
          if (!stillClosing) slot.closed.clear();
          slot.dirty = stillClosing || slot.lastLocalJson !== nextJson;
          continue;
        }
        if (res.conflict) {
          if (res.value) {
            const shouldRetry = applyInboundDoc(hostId, slot, res.value, res.version);
            if (shouldRetry && slot.dirty && conflictRetries < 1) {
              conflictRetries += 1;
              continue;
            }
          } else {
            slot.version = res.version;
          }
          break;
        }
        break;
      }
    } catch (err) {
      const code = (err as { code?: string })?.code ?? "";
      if (code === "unsupported") slot.blocked = true;
      else slot.dirty = true; // retry current shell state on the next flush, not in a tight loop
    } finally {
      slot.inflight = false;
    }
  };

  const syncHost = async (hostId: string, opts?: { forcePull?: boolean }): Promise<void> => {
    if (isInteractiveResizeActive()) return;
    const slot = ensureSlot(hostId);
    if (opts?.forcePull && !slot.closed.size) {
      if (slot.debounceTimer) {
        clearTimeout(slot.debounceTimer);
        slot.debounceTimer = null;
      }
      slot.dirty = false;
    }
    if (slot.inflight || slot.blocked) return;
    if (slot.dirty) {
      await flushHost(hostId);
      return;
    }
    slot.inflight = true;
    try {
      const res = await transport.getDoc(hostId);
      if (slots.get(hostId) !== slot) return;
      if (!res) {
        slot.blocked = true;
        return;
      }
      if (res.version < slot.version) return;
      slot.version = res.version;
      slot.readSucceeded = true;
      if (res.value) {
        applyInboundDoc(hostId, slot, res.value, res.version);
      } else {
        const lookup = makeAgentLookup();
        const currentDoc = extractHostHerdrDoc(
          hostId,
          shellStore.get().tabs,
          null,
          transport.getSpaces()[hostId] ?? [],
          lookup,
        );
        slot.lastLocalJson = stableDocJson(currentDoc);
        slot.lastSyncedJson = "";
      }
    } catch {
      // Transient RPC/offline error: keep slot retryable without marking blocked.
    } finally {
      slot.inflight = false;
    }
    if (slot.dirty) {
      await flushHost(hostId);
    }
  };

  const syncAllOnlineHosts = async (): Promise<void> => {
    const devs = transport.getDevices();
    const hostIds = new Set<string>();
    for (const d of Object.values(devs)) {
      if (d.kind === "host" && d.online) hostIds.add(d.id);
    }
    const localId = transport.getLocalHostId?.();
    if (localId) hostIds.add(localId);
    await Promise.all(Array.from(hostIds).map((id) => syncHost(id)));
  };

  const handleShellChange = (state: ShellState = shellStore.get()): void => {
    if (reconciling || isInteractiveResizeActive()) return;
    const devs = transport.getDevices();
    const spacesMap = transport.getSpaces();
    const lookup = makeAgentLookup();
    const candidateHosts = new Set<string>(slots.keys());
    for (const t of state.tabs) {
      if (t.docHostId) candidateHosts.add(t.docHostId);
    }
    for (const hostId of candidateHosts) {
      const slot = slots.get(hostId);
      if (!slot || !slot.readSucceeded || slot.blocked) continue;
      if (devs[hostId] && devs[hostId]!.online === false && hostId !== transport.getLocalHostId?.()) {
        continue;
      }
      const nextDoc = extractHostHerdrDoc(hostId, state.tabs, slot.baseDoc, spacesMap[hostId] ?? [], lookup);
      const nextJson = stableDocJson(nextDoc);
      if (nextJson === slot.lastLocalJson) continue;
      slot.lastLocalJson = nextJson;
      if (nextJson === slot.lastSyncedJson) {
        slot.dirty = false;
        if (slot.debounceTimer) {
          clearTimeout(slot.debounceTimer);
          slot.debounceTimer = null;
        }
        continue;
      }
      slot.dirty = true;
      if (slot.debounceTimer) clearTimeout(slot.debounceTimer);
      slot.debounceTimer = setTimeout(() => {
        slot.debounceTimer = null;
        void flushHost(hostId);
      }, debounceMs);
    }
  };

  const reset = (): void => {
    for (const slot of slots.values()) {
      if (slot.debounceTimer) clearTimeout(slot.debounceTimer);
    }
    slots.clear();
    offClose?.();
    offClose = undefined;
  };

  const getSlotSnapshot = (hostId: string) => {
    const slot = slots.get(hostId);
    if (!slot) return null;
    return {
      version: slot.version,
      readSucceeded: slot.readSucceeded,
      dirty: slot.dirty,
      blocked: slot.blocked,
    };
  };

  return {
    syncHost,
    syncAllOnlineHosts,
    handleShellChange,
    flushHost,
    reset,
    getSlotSnapshot,
  };
}

let sharedController: HerdrDocSyncController | null = null;

function getSharedController(): HerdrDocSyncController {
  if (!sharedController) sharedController = createHerdrDocSyncController();
  return sharedController;
}

/** Pulls the latest `herdr-app` layout doc for `hostId` right away (for example after `herdr.command pane.split`). */
export function syncHostNow(hostId: string): Promise<void> {
  return getSharedController().syncHost(hostId);
}

/** Forces an authoritative inbound pull of `herdr-app` doc for `hostId` (used after host-side `agent.create`). */
export function pullHostDocNow(hostId: string): Promise<void> {
  return getSharedController().syncHost(hostId, { forcePull: true });
}

/** Flushes local `herdr-app` doc changes for `hostId` without waiting for the debounce timer. */
export function flushHostNow(hostId: string): Promise<void> {
  const ctrl = getSharedController();
  ctrl.handleShellChange(shellStore.get());
  return ctrl.flushHost(hostId);
}

/**
 * Mounts bidirectional `herdr-app` layout sync on desktop:
 * reacts to local Tauri `local-term://doc-changed` push events, `shellStore` edits,
 * host online changes, and periodic visible catch-up polls.
 */
export function useHerdrDocSync(): void {
  const link = liveStore.use((s) => s.link);
  const onlineHostIdsKey = liveStore.use((s) => {
    const ids: string[] = [];
    for (const d of Object.values(s.devices)) {
      if (d.kind === "host" && d.online) ids.push(d.id);
    }
    ids.sort();
    return ids.join(",");
  });
  const spacesMap = liveStore.use((s) => s.spaces);
  const localHostId = localHostIdStore.use((s) => s);

  useEffect(() => {
    for (const [hostId, list] of Object.entries(spacesMap)) {
      if (list?.length) refreshHostDocSpaceNames(hostId, list);
    }
  }, [spacesMap]);

  useEffect(() => {
    if (!onlineHostIdsKey && !localHostId) return;
    const ctrl = getSharedController();
    void ctrl.syncAllOnlineHosts();
  }, [link, onlineHostIdsKey, localHostId]);

  useEffect(() => {
    const ctrl = getSharedController();
    let lastSeenTabs = shellStore.get().tabs;
    let shellSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubShell = shellStore.subscribe(() => {
      const cur = shellStore.get();
      if (cur.tabs === lastSeenTabs) return;
      lastSeenTabs = cur.tabs;
      if (shellSyncTimer !== null) clearTimeout(shellSyncTimer);
      shellSyncTimer = setTimeout(() => {
        shellSyncTimer = null;
        ctrl.handleShellChange(shellStore.get());
      }, 24);
    });
    const unsubResizeSettle = onInteractiveResizeSettled(() => {
      ctrl.handleShellChange(shellStore.get());
    });

    let docPullTimer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;
    const offListeners: Array<() => void> = [];

    if (isTauri() && native.available()) {
      void (async () => {
        const { listen } = await import("@tauri-apps/api/event");
        if (!alive) return;
        const scheduleLocalPull = () => {
          if (docPullTimer) clearTimeout(docPullTimer);
          docPullTimer = setTimeout(() => {
            docPullTimer = null;
            const id = localHostIdStore.get();
            if (id) void ctrl.syncHost(id);
          }, 80);
        };
        const offDoc = await listen("local-term://doc-changed", scheduleLocalPull);
        const offTerms = await listen("local-term://terminals-changed", scheduleLocalPull);
        if (!alive) {
          offDoc();
          offTerms();
          return;
        }
        offListeners.push(offDoc, offTerms);
      })();
    }

    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void ctrl.syncAllOnlineHosts();
      }
    };
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void ctrl.syncAllOnlineHosts();
    }, 30_000);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      alive = false;
      unsubShell();
      if (shellSyncTimer !== null) clearTimeout(shellSyncTimer);
      unsubResizeSettle();
      clearInterval(timer);
      if (docPullTimer) clearTimeout(docPullTimer);
      for (const off of offListeners) off();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, []);
}
