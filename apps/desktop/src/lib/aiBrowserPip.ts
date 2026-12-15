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
    activePortalId?: string;
    portalId?: string;
  } | null;
}

export interface FloatingAiBrowserTabLike {
  id?: string;
  kind?: string;
  hostId?: string;
  spaceId?: string;
  url?: string;
  agentKey?: string;
  activePortalId?: string;
  portalId?: string;
}

export const COMPUTER_USE_UPSTREAM_REPO = "https://github.com/Daily-AC/opencu";

function parseNumericDisplayId(displayId?: string | number): number | null {
  if (typeof displayId === "number") return Number.isFinite(displayId) ? displayId : null;
  if (typeof displayId !== "string") return null;
  const trimmed = displayId.trim().replace(/^display:/i, "");
  if (!/^\d+$/.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

/** Human-readable Chinese platform/mode label for OpenCU Computer Use surfaces. */
export function formatComputerUseModeLabel(
  platform?: string,
  mode?: string,
  displayId?: string | number,
): string {
  if (platform === "android") {
    const parsedDisplay = parseNumericDisplayId(displayId);
    if (parsedDisplay !== null) {
      return parsedDisplay > 0 ? "Android 虚拟屏" : "Android 主屏";
    }
    return mode === "agent-desktop" ? "Android 虚拟屏" : "Android 主屏";
  }
  if (platform === "macos") {
    if (mode === "agent-desktop") return "macOS 虚拟桌面";
    if (mode === "foreground") return "macOS 前台";
    return "macOS 后台";
  }
  if (platform === "windows") {
    if (mode === "agent-desktop") return "Windows 虚拟桌面";
    if (mode === "background") return "Windows 后台";
    return "Windows 前台";
  }
  if (platform === "linux") {
    return "Linux X11";
  }
  return "桌面操作";
}

/**
 * Determines whether a Computer Use PiP should use portrait dimensions (`224×400`).
 * Respects live frame/item aspect ratio whenever dimensions are known (so landscape Android
 * frames use landscape PiP), falling back to portrait for Android only before dimensions arrive.
 */
export function isPortraitComputerUseFrame(
  platform?: string,
  frameWidth?: number,
  frameHeight?: number,
): boolean {
  const w = typeof frameWidth === "number" && Number.isFinite(frameWidth) ? frameWidth : 0;
  const h = typeof frameHeight === "number" && Number.isFinite(frameHeight) ? frameHeight : 0;
  if (w > 0 && h > 0) {
    return h > w;
  }
  return platform === "android";
}

/** Dedicated scope key tagging OpenCU and AI Browser sessions initiated by the personal Assistant. */
export const ASSISTANT_CU_AGENT_KEY = "__assistant__";

/** Recognizes all canonical forms of the Assistant's dedicated scope key (`__assistant__`, `<host>/__assistant__`, `<host>/hc:__assistant__`). */
export function isAssistantPortalAgentKey(raw?: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === ASSISTANT_CU_AGENT_KEY) return true;
  const parsed = parseAgentScopeKey(trimmed);
  if (!parsed) return false;
  return parsed.rest === ASSISTANT_CU_AGENT_KEY || parsed.hcBareId === ASSISTANT_CU_AGENT_KEY;
}

export interface SelectFloatingAiBrowserInput<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  portalItems: ReadonlyArray<T>;
  activeTab?: FloatingAiBrowserTabLike | null;
  visibleLeaves?: ReadonlyArray<FloatingAiBrowserLeafLike>;
  activeAgentKeys?: ReadonlySet<string> | ReadonlyArray<string>;
  /** When true, ONLY items whose `agentKey` matches `activeAgentKeys` surface (excludes unattributed & other-agent portals). */
  strictScopeOnly?: boolean;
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

interface ParsedComputerUseState {
  sessionId: string;
  ownership: unknown;
  platform?: string;
}

function readComputerUse(item: Record<string, unknown>): ParsedComputerUseState | null {
  const raw = item.computerUse;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cu = raw as Record<string, unknown>;
  const sessionId = typeof cu.sessionId === "string" ? cu.sessionId.trim() : "";
  if (!sessionId) return null;
  return {
    sessionId,
    ownership: cu.ownership,
    ...(typeof cu.platform === "string" ? { platform: cu.platform } : {}),
  };
}

function isAiActiveOwnership(ownership: unknown): boolean {
  return ownership === "agentWorking" || ownership === "agentHandoff";
}

function isComputerUseVisibleOwnership(ownership: unknown): boolean {
  return (
    ownership === "agentWorking" ||
    ownership === "agentHandoff" ||
    ownership === "user" ||
    ownership === "stoppedByPerson"
  );
}

function effectiveOwnershipOf(item: Record<string, unknown>): unknown {
  const cu = readComputerUse(item);
  return cu ? cu.ownership : item.aiBrowserOwnership;
}

function priorityRank(item: Record<string, unknown>): number {
  const ownership = effectiveOwnershipOf(item);
  if (ownership === "agentHandoff") return 0;
  if (ownership === "agentWorking") return 1;
  if (ownership === "stoppedByPerson") return 2;
  return 3;
}

function updatedAtOf(item: Record<string, unknown>): number {
  const v = item.updatedAt;
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Selects which AI browser and OpenCU Computer Use portal items should surface in
 * the workspace-level upper-right floating PiP card.
 *
 * - Surfaces CLI / unattributed (`agentKey === undefined`) and scoped active-agent
 *   AI browser spaces (`agentWorking`/`agentHandoff`) and OpenCU `computerUse`
 *   sessions (`agentWorking`/`agentHandoff`/`user`/`stoppedByPerson`), plus pinned items.
 * - Excludes any `(hostId, spaceId)` already open inside a visible `ai-browser` leaf
 *   and any Computer Use portal already open inside a visible `portal` leaf.
 * - Derives active agent scope strictly from `visibleLeaves` whenever `visibleLeaves.length > 0`
 *   (preventing stale `activeTab.agentKey` leakage after closing panes in 3-pane splits).
 * - Hides cleanly when desktop overlays or modals are open.
 * - Yields `{ items: [], occludedByNative: true }` when an OS-native WKWebView /
 *   CEF NSView surface occupies the stage.
 * - Keeps dismissed spaces hidden until ownership transitions to `agentHandoff` or
 *   `openSeqById[id]` exceeds `dismissedById[id]`.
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
  const visiblePortalIds = new Set<string>();
  const visibleUnscopedPortalAgents = new Set<string>();
  const hasVisibleLeaves = Array.isArray(input.visibleLeaves) && input.visibleLeaves.length > 0;

  if (hasVisibleLeaves) {
    for (const leaf of input.visibleLeaves!) {
      const content = leaf?.content;
      if (!content) continue;
      if (
        content.kind === "ai-browser" &&
        typeof content.hostId === "string" &&
        typeof content.spaceId === "string" &&
        content.hostId &&
        content.spaceId
      ) {
        visibleAiSpaceKeys.add(`${content.hostId}:${content.spaceId}`);
      } else if (content.kind === "portal") {
        const pid =
          (typeof content.activePortalId === "string" && content.activePortalId.trim()) ||
          (typeof content.portalId === "string" && content.portalId.trim()) ||
          "";
        const pHost = typeof content.hostId === "string" ? content.hostId.trim() : "";
        const pAgent = typeof content.agentKey === "string" ? content.agentKey.trim() : "";
        if (pid) {
          visiblePortalIds.add(pid);
          if (pHost) visiblePortalIds.add(`${pHost}:${pid}`);
        } else if (pHost && pAgent) {
          visibleUnscopedPortalAgents.add(`${pHost}:${pAgent}`);
        }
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
  if (
    visiblePortalIds.size === 0 &&
    visibleUnscopedPortalAgents.size === 0 &&
    input.activeTab?.kind === "portal"
  ) {
    const pid =
      (typeof input.activeTab.activePortalId === "string" && input.activeTab.activePortalId.trim()) ||
      (typeof input.activeTab.portalId === "string" && input.activeTab.portalId.trim()) ||
      "";
    const pHost = typeof input.activeTab.hostId === "string" ? input.activeTab.hostId.trim() : "";
    const pAgent = typeof input.activeTab.agentKey === "string" ? input.activeTab.agentKey.trim() : "";
    if (pid) {
      visiblePortalIds.add(pid);
      if (pHost) visiblePortalIds.add(`${pHost}:${pid}`);
    } else if (pHost && pAgent) {
      visibleUnscopedPortalAgents.add(`${pHost}:${pAgent}`);
    }
  }

  const activeAgentKeys = new Set<string>();
  if (input.activeAgentKeys) {
    for (const rawKey of input.activeAgentKeys) {
      if (typeof rawKey === "string" && rawKey.trim()) {
        activeAgentKeys.add(rawKey.trim());
      }
    }
  }
  if (hasVisibleLeaves) {
    for (const leaf of input.visibleLeaves!) {
      const content = leaf?.content;
      if (
        content &&
        (content.kind === "agent" ||
          content.kind === "file" ||
          content.kind === "diff" ||
          content.kind === "portal") &&
        typeof content.agentKey === "string" &&
        content.agentKey.trim()
      ) {
        activeAgentKeys.add(content.agentKey.trim());
      }
    }
  } else if (typeof input.activeTab?.agentKey === "string" && input.activeTab.agentKey.trim()) {
    activeAgentKeys.add(input.activeTab.agentKey.trim());
  }

  const dismissedById = input.dismissedById ?? {};
  const openSeqById = input.openSeqById;
  const pinnedIds = input.pinnedIds;

  const selected: T[] = [];
  const suppressedByScope: SuppressedFloatingAiBrowserItem[] = [];
  for (const item of input.portalItems) {
    if (!item || typeof item !== "object") continue;
    const cu = readComputerUse(item);
    const spaceId =
      typeof item.aiBrowserSpaceId === "string" ? item.aiBrowserSpaceId.trim() : "";
    if (!spaceId && !cu) continue;

    const hostId = typeof item.hostId === "string" ? item.hostId.trim() : "";
    const id = typeof item.id === "string" ? item.id : "";
    const itemAgentKey =
      typeof item.agentKey === "string" && item.agentKey.trim()
        ? item.agentKey.trim()
        : undefined;

    if (spaceId && hostId && visibleAiSpaceKeys.has(`${hostId}:${spaceId}`)) {
      continue;
    }
    if (cu) {
      const openInPortalLeaf =
        Boolean(id && (visiblePortalIds.has(id) || (hostId && visiblePortalIds.has(`${hostId}:${id}`)))) ||
        Boolean(hostId && itemAgentKey && visibleUnscopedPortalAgents.has(`${hostId}:${itemAgentKey}`));
      if (openInPortalLeaf) {
        continue;
      }
    }

    const ownership = cu ? cu.ownership : item.aiBrowserOwnership;
    const isPinned = Boolean(id && pinnedIds?.has(id));
    if (cu) {
      if (!isComputerUseVisibleOwnership(ownership) && !isPinned) {
        continue;
      }
    } else if (!isAiActiveOwnership(ownership) && !isPinned) {
      continue;
    }

    // Strict dedicated scope (e.g. Assistant stage) ONLY renders portals owned by its own scope keys.
    if (input.strictScopeOnly) {
      if (
        !isPinned &&
        (activeAgentKeys.size === 0 ||
          itemAgentKey === undefined ||
          !matchesFloatingAgentScope(hostId, itemAgentKey, activeAgentKeys))
      ) {
        suppressedByScope.push({ id, spaceId: spaceId || cu?.sessionId || "", itemAgentKey });
        continue;
      }
    }

    // Assistant-owned manipulation portals (BOTH AI Browser AND OpenCU) MUST NEVER leak
    // into any workspace/terminal session (even on handoff, stoppedByPerson, or when no agent tab is active).
    // They surface strictly inside the Assistant stage (`activeAgentKeys` includes `__assistant__`).
    const activeHasAssistant = [...activeAgentKeys].some((k) => isAssistantPortalAgentKey(k));
    const isForeignAssistantPortal = Boolean(
      isAssistantPortalAgentKey(itemAgentKey) && !activeHasAssistant,
    );
    if (isForeignAssistantPortal && !isPinned) {
      suppressedByScope.push({ id, spaceId: spaceId || cu?.sessionId || "", itemAgentKey });
      continue;
    }


    // Per-instance PiP scoping: when an active agent scope is present, filter attributed
    // working portals belonging to a different agent instance, while always keeping
    // matching agents, unattributed CLI (`!itemAgentKey`), urgent `agentHandoff`, and pinned items.
    const shouldScopeFilter = cu
      ? ownership !== "agentHandoff"
      : ownership === "agentWorking";
    if (
      activeAgentKeys.size > 0 &&
      !isPinned &&
      shouldScopeFilter &&
      itemAgentKey !== undefined &&
      !matchesFloatingAgentScope(hostId, itemAgentKey, activeAgentKeys)
    ) {
      suppressedByScope.push({ id, spaceId: spaceId || cu?.sessionId || "", itemAgentKey });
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
