import type { PortalItem } from "@herdr-pocket/protocol";
import { createStore } from "./store";
import { currentWorkspace } from "./workspaceAccess";

/** Prefix distinguishing ephemeral optimistic remote-link portal tabs from committed host portals. */
export const PENDING_REMOTE_PORTAL_PREFIX = "pending-link:";

export interface PendingRemoteLinkEntry {
  readonly id: string;
  readonly hostId: string;
  readonly agentKey?: string;
  readonly tabAgentKey: string;
  /** Sanitized `hostname[:port]` only — never retains query strings, credentials, or opaque tokens. */
  readonly displayHost: string;
  readonly title: string;
  readonly startedAt: number;
}

interface PendingRemoteLinkState {
  readonly byId: Readonly<Record<string, PendingRemoteLinkEntry>>;
}

export const remoteLinkPendingStore = createStore<PendingRemoteLinkState>({ byId: {} });

let pendingSeq = 0;

export function isPendingRemotePortalId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(PENDING_REMOTE_PORTAL_PREFIX);
}

/** Extracts ONLY `hostname[:port]` for safe connecting-state display without leaking URL paths/queries. */
export function sanitizeRemoteLinkDisplayHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.host) return parsed.host;
  } catch {
    // fallback below
  }
  return "远程网页";
}

export function derivePendingRemoteLinkTitle(rawUrl: string, explicitTitle?: string): string {
  const clean = explicitTitle?.trim().replace(/\s+/g, " ") ?? "";
  if (clean && !/^https?:\/\//i.test(clean)) {
    return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
  }
  return sanitizeRemoteLinkDisplayHost(rawUrl);
}

/**
 * Registers an ephemeral pending remote-link entry (strictly outside `portalStore` so rejected,
 * mismatched, or failed opens never publish into the portal store) and opens a workspace tab at 0ms
 * when Desktop work mode is active.
 */
export function beginPendingRemoteLinkTab(opts: {
  readonly hostId: string;
  readonly agentKey?: string;
  readonly url: string;
  readonly title?: string;
}): PendingRemoteLinkEntry | null {
  const ws = currentWorkspace();
  if (!ws || ws.store.get().workbenchMode === "assistant") return null;
  const hostId = opts.hostId.trim();
  if (!hostId) return null;
  const id = `${PENDING_REMOTE_PORTAL_PREFIX}${++pendingSeq}`;
  const tabAgentKey = opts.agentKey?.trim() || `${hostId}/remote-link`;
  const displayHost = sanitizeRemoteLinkDisplayHost(opts.url);
  const title = derivePendingRemoteLinkTitle(opts.url, opts.title);
  const entry: PendingRemoteLinkEntry = {
    id,
    hostId,
    ...(opts.agentKey?.trim() ? { agentKey: opts.agentKey.trim() } : {}),
    tabAgentKey,
    displayHost,
    title,
    startedAt: Date.now(),
  };
  remoteLinkPendingStore.set((prev) => ({ byId: { ...prev.byId, [id]: entry } }));
  ws.openPortalTab(hostId, tabAgentKey, title, { activePortalId: id });
  return entry;
}

/** Promotes a 0ms optimistic pending tab to the validated real remote browser `PortalItem`. */
export function promotePendingRemoteLinkTab(pendingId: string | null | undefined, item: PortalItem): boolean {
  const entry = pendingId ? remoteLinkPendingStore.get().byId[pendingId] : undefined;
  if (pendingId && entry) {
    remoteLinkPendingStore.set((prev) => {
      const next = { ...prev.byId };
      delete next[pendingId];
      return { byId: next };
    });
  }
  const ws = currentWorkspace();
  if (!ws || ws.store.get().workbenchMode === "assistant") return false;
  const tabAgentKey = entry?.tabAgentKey || item.agentKey?.trim() || `${item.hostId}/remote-link`;
  const title = item.title?.trim() || entry?.title || sanitizeRemoteLinkDisplayHost(item.url || "");
  ws.openPortalTab(item.hostId, tabAgentKey, title, { activePortalId: item.id });
  return true;
}

/** Cleans up an optimistic pending entry and closes its tab ONLY if still showing that exact pending ID. */
export function rollbackPendingRemoteLinkTab(pendingId: string | null | undefined): void {
  if (!pendingId) return;
  const entry = remoteLinkPendingStore.get().byId[pendingId];
  if (entry) {
    remoteLinkPendingStore.set((prev) => {
      const next = { ...prev.byId };
      delete next[pendingId];
      return { byId: next };
    });
  }
  const ws = currentWorkspace();
  if (!ws) return;
  const tabs = ws.store.get().tabs;
  for (const tab of tabs) {
    const leaves = ws.tabLeaves(tab);
    if (
      leaves.length === 1 &&
      leaves[0]?.content.kind === "portal" &&
      leaves[0].content.activePortalId === pendingId
    ) {
      ws.closeTab(tab.id);
      break;
    }
  }
}

export function clearPendingRemoteLinks(): void {
  remoteLinkPendingStore.set({ byId: {} });
}
