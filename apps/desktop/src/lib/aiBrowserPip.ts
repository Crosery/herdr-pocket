/**
 * Pure selector and lightweight native-surface occlusion counter for the
 * workspace-level top-right Floating AI Browser PiP (`AiBrowserFloatingPiP`).
 *
 * Zero React or DOM globals required at import time. Intentionally decoupled
 * from global modal/backdrop visibility counters so yielding to an active
 * OS-native browser surface never hides the user's own browser view.
 */

export interface FloatingAiBrowserLeafLike {
  id?: string;
  content?: {
    kind?: string;
    hostId?: string;
    spaceId?: string;
    url?: string;
    agentKey?: string;
  } | null;
}

export interface FloatingAiBrowserTabLike {
  id?: string;
  kind?: string;
  hostId?: string;
  spaceId?: string;
  url?: string;
  agentKey?: string;
}

export interface SelectFloatingAiBrowserInput<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  portalItems: ReadonlyArray<T>;
  activeTab?: FloatingAiBrowserTabLike | null;
  visibleLeaves?: ReadonlyArray<FloatingAiBrowserLeafLike>;
  activeAgentKeys?: ReadonlySet<string> | ReadonlyArray<string>;
  dismissedById?: Record<string, number>;
  openSeqById?: Record<string, number>;
  pinnedIds?: ReadonlySet<string>;
  overlaysOpen?: number;
  modalOpen?: boolean;
  nativeSurfaceOccluded?: boolean;
}

export interface SuppressedFloatingAiBrowserItem {
  id: string;
  spaceId: string;
  itemAgentKey?: string;
}

export interface SelectFloatingAiBrowserResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  items: T[];
  occludedByNative: boolean;
  suppressedByScope?: SuppressedFloatingAiBrowserItem[];
}

interface ParsedAgentScopeKey {
  hostId: string | null;
  rest: string;
  hcBareId: string | null;
}

function parseAgentScopeKey(raw: string): ParsedAgentScopeKey | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  let hostId: string | null = null;
  let rest = trimmed;
  if (slash > 0) {
    hostId = trimmed.slice(0, slash).trim() || null;
    rest = trimmed.slice(slash + 1).trim();
  } else if (slash === 0) {
    rest = trimmed.slice(1).trim();
  }
  if (!rest || rest === "hc:") return null;
  let hcBareId: string | null = null;
  if (rest.startsWith("hc:")) {
    const stripped = rest.slice(3).trim();
    hcBareId = stripped || null;
  } else if (!rest.includes(":")) {
    hcBareId = rest;
  }
  return { hostId, rest, hcBareId };
}

/**
 * Matches a portal item's agent attribution (`<hostId>/hc:<id>`, `<hostId>/<id>`,
 * or bare `<id>`) against the currently active agent scope set. Strictly scoped by
 * `itemHostId` so `host1/hc:t1` never collides with `host2/hc:t1`.
 */
export function matchesFloatingAgentScope(
  itemHostId: string,
  itemAgentKey: string | undefined,
  activeAgentKeys: ReadonlySet<string>,
): boolean {
  if (typeof itemAgentKey !== "string" || activeAgentKeys.size === 0) return false;
  const parsedItem = parseAgentScopeKey(itemAgentKey);
  if (!parsedItem) return false;
  const trimmedItemHost = typeof itemHostId === "string" ? itemHostId.trim() : "";
  if (parsedItem.hostId && trimmedItemHost && parsedItem.hostId !== trimmedItemHost) {
    return false;
  }
  const effectiveItemHost = parsedItem.hostId || trimmedItemHost || null;

  for (const rawActive of activeAgentKeys) {
    if (typeof rawActive !== "string") continue;
    const parsedActive = parseAgentScopeKey(rawActive);
    if (!parsedActive) continue;

    if (parsedActive.hostId) {
      if (!effectiveItemHost || effectiveItemHost !== parsedActive.hostId) {
        continue;
      }
    }

    if (parsedItem.rest === parsedActive.rest) {
      return true;
    }
    if (parsedItem.hcBareId && parsedActive.hcBareId && parsedItem.hcBareId === parsedActive.hcBareId) {
      return true;
    }
  }
  return false;
}

function isAiActiveOwnership(ownership: unknown): boolean {
  return ownership === "agentWorking" || ownership === "agentHandoff";
}

function priorityRank(item: Record<string, unknown>): number {
  const ownership = item.aiBrowserOwnership;
  if (ownership === "agentHandoff") return 0;
  if (ownership === "agentWorking") return 1;
  return 2;
}

function updatedAtOf(item: Record<string, unknown>): number {
  const v = item.updatedAt;
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Selects which AI browser portal items should surface in the workspace-level
 * top-right floating PiP card.
 *
 * - Surfaces CLI / unattributed (`agentKey === undefined`) and cross-agent
 *   AI browser spaces whenever `aiBrowserOwnership` is `agentWorking` or
 *   `agentHandoff`, or when explicitly pinned.
 * - Excludes any `(hostId, spaceId)` already open inside a visible `ai-browser` leaf.
 * - Hides cleanly when desktop overlays or modals are open.
 * - Yields `{ items: [], occludedByNative: true }` when an OS-native WKWebView /
 *   CEF NSView surface occupies the stage.
 * - Keeps dismissed `agentWorking` spaces hidden until ownership transitions to
 *   `agentHandoff` or `openSeqById[id]` exceeds `dismissedById[id]`.
 */
export function selectFloatingAiBrowserItems<
  T extends Record<string, unknown> = Record<string, unknown>,
>(input: SelectFloatingAiBrowserInput<T>): SelectFloatingAiBrowserResult<T> {
  if ((input.overlaysOpen ?? 0) > 0 || Boolean(input.modalOpen)) {
    return { items: [], occludedByNative: false };
  }

  if (Boolean(input.nativeSurfaceOccluded)) {
    return { items: [], occludedByNative: true };
  }

  const visibleAiSpaceKeys = new Set<string>();
  if (Array.isArray(input.visibleLeaves)) {
    for (const leaf of input.visibleLeaves) {
      const content = leaf?.content;
      if (
        content &&
        content.kind === "ai-browser" &&
        typeof content.hostId === "string" &&
        typeof content.spaceId === "string" &&
        content.hostId &&
        content.spaceId
      ) {
        visibleAiSpaceKeys.add(`${content.hostId}:${content.spaceId}`);
      }
    }
  }
  if (
    visibleAiSpaceKeys.size === 0 &&
    input.activeTab?.kind === "ai-browser" &&
    typeof input.activeTab.hostId === "string" &&
    typeof input.activeTab.spaceId === "string" &&
    input.activeTab.hostId &&
    input.activeTab.spaceId
  ) {
    visibleAiSpaceKeys.add(`${input.activeTab.hostId}:${input.activeTab.spaceId}`);
  }

  const activeAgentKeys = new Set<string>();
  if (input.activeAgentKeys) {
    for (const rawKey of input.activeAgentKeys) {
      if (typeof rawKey === "string" && rawKey.trim()) {
        activeAgentKeys.add(rawKey.trim());
      }
    }
  }
  if (typeof input.activeTab?.agentKey === "string" && input.activeTab.agentKey.trim()) {
    activeAgentKeys.add(input.activeTab.agentKey.trim());
  }
  if (Array.isArray(input.visibleLeaves)) {
    for (const leaf of input.visibleLeaves) {
      const content = leaf?.content;
      if (
        content &&
        content.kind === "agent" &&
        typeof content.agentKey === "string" &&
        content.agentKey.trim()
      ) {
        activeAgentKeys.add(content.agentKey.trim());
      }
    }
  }

  const dismissedById = input.dismissedById ?? {};
  const openSeqById = input.openSeqById;
  const pinnedIds = input.pinnedIds;

  const selected: T[] = [];
  const suppressedByScope: SuppressedFloatingAiBrowserItem[] = [];
  for (const item of input.portalItems) {
    if (!item || typeof item !== "object") continue;
    const spaceId =
      typeof item.aiBrowserSpaceId === "string" ? item.aiBrowserSpaceId.trim() : "";
    if (!spaceId) continue;

    const hostId = typeof item.hostId === "string" ? item.hostId.trim() : "";
    if (hostId && visibleAiSpaceKeys.has(`${hostId}:${spaceId}`)) {
      continue;
    }

    const id = typeof item.id === "string" ? item.id : "";
    const ownership = item.aiBrowserOwnership;
    const isPinned = Boolean(id && pinnedIds?.has(id));
    if (!isAiActiveOwnership(ownership) && !isPinned) {
      continue;
    }

    const itemAgentKey =
      typeof item.agentKey === "string" && item.agentKey.trim()
        ? item.agentKey.trim()
        : undefined;

    // Per-instance PiP scoping: when an active agent scope is present, filter attributed
    // `agentWorking` portals belonging to a different agent instance, while always keeping
    // matching agents, unattributed CLI (`!itemAgentKey`), urgent `agentHandoff`, and pinned items.
    if (
      activeAgentKeys.size > 0 &&
      !isPinned &&
      ownership === "agentWorking" &&
      itemAgentKey !== undefined &&
      !matchesFloatingAgentScope(hostId, itemAgentKey, activeAgentKeys)
    ) {
      suppressedByScope.push({ id, spaceId, itemAgentKey });
      continue;
    }

    if (id && !isPinned) {
      const dismissedMark = dismissedById[id];
      if (typeof dismissedMark === "number" && Number.isFinite(dismissedMark)) {
        if (ownership !== "agentHandoff") {
          const hasSeq =
            openSeqById !== undefined &&
            Object.prototype.hasOwnProperty.call(openSeqById, id) &&
            typeof openSeqById[id] === "number" &&
            Number.isFinite(openSeqById[id]);
          if (hasSeq) {
            if (openSeqById[id]! <= dismissedMark) {
              continue;
            }
          } else if (dismissedMark > 0) {
            continue;
          }
        }
      }
    }

    selected.push(item);
  }

  selected.sort((a, b) => {
    const rankDiff = priorityRank(a) - priorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    return updatedAtOf(b) - updatedAtOf(a);
  });

  return suppressedByScope.length > 0
    ? { items: selected, occludedByNative: false, suppressedByScope }
    : { items: selected, occludedByNative: false };
}

// ---------------------------------------------------------------------------
// Lightweight Native Browser Surface Occlusion Registry (no DOM/React deps)
// ---------------------------------------------------------------------------

let nativeBrowserSurfaceCount = 0;
const nativeSurfaceListeners = new Set<() => void>();

function notifyNativeSurfaceListeners(): void {
  for (const fn of [...nativeSurfaceListeners]) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

/**
 * Registers an active OS-native browser child surface (such as an attached CEF
 * NSView/HWND). Returns a cleanup callback that decrements the count.
 */
export function registerNativeBrowserSurface(): () => void {
  nativeBrowserSurfaceCount += 1;
  notifyNativeSurfaceListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    nativeBrowserSurfaceCount = Math.max(0, nativeBrowserSurfaceCount - 1);
    notifyNativeSurfaceListeners();
  };
}

export function getNativeBrowserSurfaceCount(): number {
  return nativeBrowserSurfaceCount;
}

export function subscribeNativeBrowserSurface(listener: () => void): () => void {
  nativeSurfaceListeners.add(listener);
  return () => {
    nativeSurfaceListeners.delete(listener);
  };
}
