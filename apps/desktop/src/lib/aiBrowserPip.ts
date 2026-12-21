/**
 * Geometry, selection and lightweight native-surface occlusion counter for the
 * workspace-level top-right Floating AI Browser PiP (`AiBrowserFloatingPiP`).
 *
 * Zero React or DOM globals required at import time. Intentionally decoupled
 * from global modal/backdrop visibility counters so yielding to an active
 * OS-native browser surface never hides the user's own browser view.
 */

/** Same inset as the CSS right anchor. The available area always wins over preferred minima. */
export const PIP_MARGIN = 14;
export const PIP_DEFAULT = { w: 352, h: 248 } as const;
export const PIP_PORTRAIT = { w: 224, h: 400 } as const;
const PIP_MIN_W = 264;
const PIP_PORTRAIT_MIN_W = 200;
const PIP_MIN_H = 188;
const PIP_MAX_W = 720;
const PIP_MAX_H = 560;
const PIP_TOP = 38;

export interface FloatingPipBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PipResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

function pixels(value: number | null, fallback = 0): number {
  // Rounding a percentage-sized border box would shift its fixed edge during scale().
  return value !== null && Number.isFinite(value) ? value : fallback;
}

function fit(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Fit size first, then position. Null coordinates mean the default upper-right anchor. */
export function clampFloatingPipBox(
  box: { x: number | null; y: number | null; w: number; h: number },
  parentW: number,
  parentH: number,
  opts: { portrait?: boolean; collapsed?: boolean; measured?: boolean; anchorTop?: number } = {},
): FloatingPipBox {
  const width = Number.isFinite(parentW) ? Math.max(0, Math.floor(parentW)) : 0;
  const height = Number.isFinite(parentH) ? Math.max(0, Math.floor(parentH)) : 0;
  const insetX = Math.min(PIP_MARGIN, Math.floor(width / 2));
  const insetY = Math.min(PIP_MARGIN, Math.floor(height / 2));
  const preferred = opts.portrait ? PIP_PORTRAIT : PIP_DEFAULT;
  // The measured border box already includes any compact CSS limits, including the search bar.
  const intrinsic = opts.collapsed || opts.measured;
  const minW = intrinsic ? 0 : opts.portrait ? PIP_PORTRAIT_MIN_W : PIP_MIN_W;
  const minH = intrinsic ? 0 : PIP_MIN_H;
  const top = pixels(opts.anchorTop ?? null, PIP_TOP);
  const w = fit(pixels(box.w, preferred.w), minW, Math.min(PIP_MAX_W, width - insetX * 2));
  const h = fit(pixels(box.h, preferred.h), minH, Math.min(PIP_MAX_H, height - insetY * 2));
  const right = width - insetX - w;
  return {
    x: fit(pixels(box.x, right), insetX, right),
    y: fit(pixels(box.y, top), insetY, height - insetY - h),
    w,
    h,
  };
}

/** Resize from a fitted border box. Limit the moving edge before deriving the opposite coordinate. */
export function resizeFloatingPipBox(
  start: FloatingPipBox,
  edge: PipResizeEdge,
  dx: number,
  dy: number,
  parentW: number,
  parentH: number,
  portrait: boolean,
): FloatingPipBox {
  const box = clampFloatingPipBox(start, parentW, parentH, { portrait, measured: true });
  if (parentW <= 2 * PIP_MARGIN || parentH <= 2 * PIP_MARGIN || !box.w || !box.h) return box;
  const minW = Math.min(box.w, portrait ? PIP_PORTRAIT_MIN_W : PIP_MIN_W);
  const minH = Math.min(box.h, PIP_MIN_H);
  if (edge.includes("w")) {
    const right = box.x + box.w;
    box.w = fit(box.w - pixels(dx), minW, Math.min(PIP_MAX_W, right - PIP_MARGIN));
    box.x = right - box.w;
  } else if (edge.includes("e")) {
    box.w = fit(box.w + pixels(dx), minW, Math.min(PIP_MAX_W, Math.floor(parentW) - box.x - PIP_MARGIN));
  }
  if (edge.includes("n")) {
    const bottom = box.y + box.h;
    box.h = fit(box.h - pixels(dy), minH, Math.min(PIP_MAX_H, bottom - PIP_MARGIN));
    box.y = bottom - box.h;
  } else if (edge.includes("s")) {
    box.h = fit(box.h + pixels(dy), minH, Math.min(PIP_MAX_H, Math.floor(parentH) - box.y - PIP_MARGIN));
  }
  return box;
}

/** Only the latest sample matters until the display is ready. A frame ID of zero is valid. */
export function createPipPreview(
  draw: (dx: number, dy: number) => void,
  clock: Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame"> = window,
) {
  let frame: number | null = null;
  let dx = 0;
  let dy = 0;
  const render = () => {
    frame = null;
    draw(dx, dy);
  };
  return {
    move(x: number, y: number) {
      dx = x;
      dy = y;
      frame ??= clock.requestAnimationFrame(render);
    },
    cancel() {
      if (frame !== null) clock.cancelAnimationFrame(frame);
      frame = null;
    },
  };
}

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
  hostId?: string;
  spaceId: string;
  itemAgentKey?: string;
}

/** Builds a collision-free `${hostId}:${id}` key for floating PiP indexing/dedup while supporting bare `id` fallback. */
export function makeFloatingPipItemKey(item: { id: string; hostId?: unknown }): string {
  const hostId = typeof item.hostId === "string" ? item.hostId.trim() : "";
  return hostId ? `${hostId}:${item.id}` : item.id;
}

function readHostScopedRecordValue<V>(
  map: Readonly<Record<string, V>> | undefined,
  compositeKey: string,
  bareId: string,
): { found: boolean; value: V | undefined } {
  if (!map) return { found: false, value: undefined };
  if (Object.prototype.hasOwnProperty.call(map, compositeKey)) {
    return { found: true, value: map[compositeKey] };
  }
  if (bareId !== compositeKey && Object.prototype.hasOwnProperty.call(map, bareId)) {
    return { found: true, value: map[bareId] };
  }
  return { found: false, value: undefined };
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
    !hasVisibleLeaves &&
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
    !hasVisibleLeaves &&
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
  // A dedicated stage owns its explicit keys, even when none remain during a tab switch.
  const dedicatedKeys = input.strictScopeOnly && input.activeAgentKeys !== undefined;
  if (!dedicatedKeys && hasVisibleLeaves) {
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
  } else if (!dedicatedKeys && typeof input.activeTab?.agentKey === "string" && input.activeTab.agentKey.trim()) {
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
    const compositeId = hostId && id ? `${hostId}:${id}` : id;
    const isPinned = Boolean(id && (pinnedIds?.has(compositeId) || pinnedIds?.has(id)));
    if (cu) {
      if (!isComputerUseVisibleOwnership(ownership) && !isPinned) {
        continue;
      }
    } else if (!isAiActiveOwnership(ownership) && !isPinned) {
      continue;
    }

    // Pins and urgent handoffs may cross ordinary workspace panes, never the Assistant boundary.
    const scopedWork = cu ? ownership !== "agentHandoff" : ownership === "agentWorking";
    const needsMatch = input.strictScopeOnly || isAssistantPortalAgentKey(itemAgentKey) ||
      (activeAgentKeys.size > 0 && !isPinned && scopedWork && itemAgentKey !== undefined);
    if (needsMatch && !matchesFloatingAgentScope(hostId, itemAgentKey, activeAgentKeys)) {
      const suppressedEntry: SuppressedFloatingAiBrowserItem = {
        id,
        spaceId: spaceId || cu?.sessionId || "",
        itemAgentKey,
      };
      // Attach `hostId` as a non-enumerable own property so host-aware consumers can deduplicate
      // cross-host collisions without altering enumerable keys expected by existing scope tests.
      if (hostId) {
        Object.defineProperty(suppressedEntry, "hostId", {
          value: hostId,
          enumerable: false,
          configurable: true,
        });
      }
      suppressedByScope.push(suppressedEntry);
      continue;
    }

    if (id && !isPinned) {
      const dismissedEntry = readHostScopedRecordValue(dismissedById, compositeId, id);
      const dismissedMark = dismissedEntry.value;
      if (typeof dismissedMark === "number" && Number.isFinite(dismissedMark)) {
        if (ownership !== "agentHandoff") {
          const seqEntry = readHostScopedRecordValue(openSeqById, compositeId, id);
          const hasSeq = seqEntry.found && typeof seqEntry.value === "number" && Number.isFinite(seqEntry.value);
          if (hasSeq) {
            if (seqEntry.value! <= dismissedMark) {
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

/**
 * Sticky active-session latch for the top-right floating PiP when multiple AI Browser
 * or OpenCU sessions update concurrently (`updatedAt` churn).
 *
 * Precedence:
 * 1. Explicit user click (`userSelectedId`) if still present in `items`.
 * 2. Urgent `agentHandoff` promotion: if the previous active session is NOT in `agentHandoff`
 *    and another session enters `agentHandoff`, immediately surface the handoff session.
 * 3. Previous active session (`prevActiveId`) if still present in `items` (prevents `#1`/`#2`
 *    flip-flopping when two concurrent `agentWorking` spaces emit frames interleaved).
 * 4. Fallback to `items[0]`.
 */
function matchesPipTargetId<T extends { id: string; hostId?: string }>(item: T, targetId: string): boolean {
  return makeFloatingPipItemKey(item) === targetId || item.id === targetId;
}

export function resolveStickyFloatingPipItem<T extends { id: string; hostId?: string }>(
  items: readonly T[],
  prevActiveId: string | null,
  userSelectedId: string | null,
  getOwnership: (item: T) => unknown,
): T | null {
  if (items.length === 0) return null;
  if (userSelectedId) {
    const picked = items.find((it) => matchesPipTargetId(it, userSelectedId));
    if (picked) return picked;
  }
  const prev = prevActiveId ? items.find((it) => matchesPipTargetId(it, prevActiveId)) : undefined;
  if (prev) {
    const prevOwn = getOwnership(prev);
    if (prevOwn !== "agentHandoff") {
      const urgent = items.find((it) => getOwnership(it) === "agentHandoff");
      if (urgent) return urgent;
    }
    return prev;
  }
  return items[0] ?? null;
}

/**
 * Extracts the explicit AI action timestamp (`aiBrowserLastActionAt`, `aiBrowserCursor.at`,
 * or `computerUse.cursor.at`) for an AI-owned floating PiP item. Returns `0` for user-owned
 * or idle items so background frame/network churn never triggers false auto-focus switches.
 */
export function getFloatingPipAiActionAt(item: {
  aiBrowserOwnership?: unknown;
  aiBrowserLastActionAt?: number;
  aiBrowserCursor?: { at?: number };
  computerUse?: { ownership?: unknown; cursor?: { at?: number } };
}): number {
  if (item.computerUse) {
    const own = item.computerUse.ownership;
    if (own !== "agentWorking" && own !== "agentHandoff") return 0;
    const cursorAt = item.computerUse.cursor?.at;
    return typeof cursorAt === "number" && Number.isFinite(cursorAt) ? cursorAt : 0;
  }
  const own = item.aiBrowserOwnership;
  if (own !== "agentWorking" && own !== "agentHandoff") return 0;
  const explicitAt =
    typeof item.aiBrowserLastActionAt === "number" && Number.isFinite(item.aiBrowserLastActionAt)
      ? item.aiBrowserLastActionAt
      : 0;
  const cursorAt =
    typeof item.aiBrowserCursor?.at === "number" && Number.isFinite(item.aiBrowserCursor.at)
      ? item.aiBrowserCursor.at
      : 0;
  return Math.max(explicitAt, cursorAt);
}

export interface AutoFocusFloatingPipInput<T extends { id: string; hostId?: string }> {
  items: readonly T[];
  prevActiveId: string | null;
  userSelectedId: string | null;
  /**
   * Optional legacy local-clock timestamp of manual pill click / takeover (`0` when none).
   * Only used as a fallback when neither `manualActionBaselines` nor `manualBaselineById`
   * is provided, because comparing remote host timestamps against viewer `Date.now()` fails
   * under cross-host clock skew.
   */
  manualSelectAt?: number;
  /**
   * Per-space AI action watermark captured at manual selection (same-host clock vs same-host clock;
   * unseen spaces default to `0`). 100% immune to cross-host clock skew (±24h / ±1y).
   */
  manualActionBaselines?: Readonly<Record<string, number>>;
  /** Backward-compatible alias of `manualActionBaselines`. */
  manualBaselineById?: Readonly<Record<string, number>>;
  /** Per-item AI action timestamp seen on the previous committed render (identifies genuinely NEW actions). */
  prevActionAtById?: Readonly<Record<string, number>>;
  getOwnership: (item: T) => unknown;
  getActionAt: (item: T) => number;
  /** Optional host identifier extractor so cross-host comparisons never compare unsynchronized wall clocks. */
  getHostId?: (item: T) => string | undefined;
}

/**
 * Deterministic multi-space auto-focus resolver built on top of `resolveStickyFloatingPipItem`.
 *
 * - Keeps sticky anti-flicker behavior when concurrent spaces only churn frames (`updatedAt`).
 * - Auto-switches focus to another AI-active space (`#2`) whenever `#2` receives a genuinely NEW
 *   AI open/action/cursor timestamp strictly newer than its previously observed action (and for
 *   same-host spaces, strictly newer than `#1`'s last AI action).
 * - Respects explicit manual user clicks / takeovers using clock-skew-immune per-space baseline
 *   watermarks (`candActionAt > (manualActionBaselines[cand.id] ?? 0)`), comparing each space's
 *   remote-host timestamp strictly against its own remote-host watermark.
 * - Never lets a background `agentWorking` action hijack an active `agentHandoff` unless the
 *   challenger is also in `agentHandoff`.
 */
export function resolveAutoFocusFloatingPipItem<T extends { id: string; hostId?: string }>(
  input: AutoFocusFloatingPipInput<T>,
): T | null {
  const {
    items,
    prevActiveId,
    userSelectedId,
    manualSelectAt = 0,
    manualActionBaselines,
    manualBaselineById,
    prevActionAtById,
    getOwnership,
    getActionAt,
    getHostId,
  } = input;
  const sticky = resolveStickyFloatingPipItem(items, prevActiveId, userSelectedId, getOwnership);
  if (!sticky || items.length <= 1) return sticky;

  const stickyKey = makeFloatingPipItemKey(sticky);
  const stickyOwn = getOwnership(sticky);
  const stickyActionAt = getActionAt(sticky);
  const stickyHostId = getHostId ? getHostId(sticky) : sticky.hostId;
  const hasManualPin = Boolean(userSelectedId && matchesPipTargetId(sticky, userSelectedId));
  const effectiveManualAt =
    Number.isFinite(manualSelectAt) && manualSelectAt > 0 ? manualSelectAt : 0;
  const effectiveBaselines = manualActionBaselines ?? manualBaselineById;
  const hasPrevMap = prevActionAtById !== undefined;
  const stickyPrevEntry = readHostScopedRecordValue(prevActionAtById, stickyKey, sticky.id);
  const stickyHasNewAction =
    hasPrevMap && stickyPrevEntry.found && stickyActionAt > (stickyPrevEntry.value ?? 0);

  let winner: T | null = null;
  let winnerActionAt = stickyActionAt;
  let winnerDelta = 0;
  let winnerIsHandoff = false;

  for (const cand of items) {
    const candKey = makeFloatingPipItemKey(cand);
    if (candKey === stickyKey) continue;
    const candOwn = getOwnership(cand);
    const candIsHandoff = candOwn === "agentHandoff";
    if (candOwn !== "agentWorking" && !candIsHandoff) continue;
    // Never let a background `agentWorking` action steal focus from an active human handoff.
    if (stickyOwn === "agentHandoff" && !candIsHandoff) continue;

    const candActionAt = getActionAt(cand);
    if (!(candActionAt > 0)) continue;

    // Must be genuinely NEW compared to the previous render (or a newly opened space).
    let prevCandActionAt = 0;
    const prevCandEntry = readHostScopedRecordValue(prevActionAtById, candKey, cand.id);
    if (hasPrevMap && prevCandEntry.found) {
      prevCandActionAt = prevCandEntry.value ?? 0;
      if (!(candActionAt > prevCandActionAt)) continue;
    }

    // Same-host spaces share a clock so candidate action must be strictly newer than sticky's last action.
    // Different hosts may have arbitrary wall-clock skew (±24h+): never compare raw wall clocks across
    // different hosts; instead require that sticky did not also receive a new action on this tick.
    const candHostId = getHostId ? getHostId(cand) : cand.hostId;
    const isCrossHost = Boolean(stickyHostId && candHostId && stickyHostId !== candHostId);
    if (isCrossHost) {
      if (stickyHasNewAction) continue;
      if (!hasPrevMap && effectiveBaselines === undefined && !(candActionAt > stickyActionAt)) continue;
    } else if (!(candActionAt > stickyActionAt)) {
      continue;
    }

    // Respect manual user pill-click / takeover until a strictly newer AI action occurs.
    let candRefAt = prevCandActionAt;
    if (hasManualPin || effectiveManualAt > 0) {
      if (effectiveBaselines !== undefined) {
        // Clock-skew-immune same-space watermark comparison: remote clock vs same space's remote clock
        // (`0` for newly opened spaces not present at manual selection time).
        const baselineEntry = readHostScopedRecordValue(effectiveBaselines, candKey, cand.id);
        const baselineAt = baselineEntry.value ?? 0;
        if (!(candActionAt > baselineAt)) continue;
        candRefAt = Math.max(candRefAt, baselineAt);
      } else if (effectiveManualAt > 0 && !(candActionAt > effectiveManualAt)) {
        // Backward-compatible fallback when caller supplies only `manualSelectAt` without baselines.
        continue;
      }
    }

    const candDelta = candActionAt - candRefAt;
    const winnerHostId = winner ? (getHostId ? getHostId(winner) : winner.hostId) : undefined;
    const challengersCrossHost = Boolean(winner && winnerHostId && candHostId && winnerHostId !== candHostId);

    if (
      !winner ||
      (candIsHandoff && !winnerIsHandoff) ||
      (candIsHandoff === winnerIsHandoff &&
        (challengersCrossHost ? candDelta > winnerDelta : candActionAt > winnerActionAt))
    ) {
      winner = cand;
      winnerActionAt = candActionAt;
      winnerDelta = candDelta;
      winnerIsHandoff = candIsHandoff;
    }
  }

  return winner ?? sticky;
}

/**
 * Preserves deterministic arrival-order `#1 / #2 / #3` pill slots across `updatedAt` ticks
 * so multi-session pills never jump left and right while concurrent sessions stream frames.
 */
export function orderFloatingPipSpacePills<T extends { id: string; hostId?: string; createdAt?: number }>(
  items: readonly T[],
  firstSeenById: Map<string, number>,
  seqRef: { next: number },
): T[] {
  const presentKeys = new Set<string>();
  for (const it of items) {
    const key = makeFloatingPipItemKey(it);
    presentKeys.add(key);
    if (!firstSeenById.has(key)) {
      seqRef.next += 1;
      firstSeenById.set(key, seqRef.next);
    }
  }
  for (const id of [...firstSeenById.keys()]) {
    if (!presentKeys.has(id)) {
      firstSeenById.delete(id);
    }
  }
  return [...items].sort((a, b) => {
    const ca = typeof a.createdAt === "number" && Number.isFinite(a.createdAt) ? a.createdAt : null;
    const cb = typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : null;
    if (ca !== null && cb !== null && ca !== cb) {
      return ca - cb;
    }
    return (firstSeenById.get(makeFloatingPipItemKey(a)) ?? 0) - (firstSeenById.get(makeFloatingPipItemKey(b)) ?? 0);
  });
}
