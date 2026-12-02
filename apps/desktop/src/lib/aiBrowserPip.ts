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
  dismissedById?: Record<string, number>;
  openSeqById?: Record<string, number>;
  pinnedIds?: ReadonlySet<string>;
  overlaysOpen?: number;
  modalOpen?: boolean;
  nativeSurfaceOccluded?: boolean;
}

export interface SelectFloatingAiBrowserResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  items: T[];
  occludedByNative: boolean;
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

  const dismissedById = input.dismissedById ?? {};
  const openSeqById = input.openSeqById;
  const pinnedIds = input.pinnedIds;

  const selected: T[] = [];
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

  return { items: selected, occludedByNative: false };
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
