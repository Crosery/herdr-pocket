/**
 * Pure TypeScript core for built-in browser chrome UX parity:
 * Find-in-page, zoom ladder, viewport presets, per-site color scheme,
 * browser history store, omnibox suggestion ranking, responsive toolbar
 * overflow hysteresis, load-error classification & retry backoff, and
 * cross-platform keyboard shortcut matching.
 *
 * Zero React or DOM globals required at import time.
 */
import type { PortalFrameTransport, PortalInputAction } from "@herdr-pocket/protocol";

type WheelInput = Extract<PortalInputAction, { type: "wheel" }>;
type SendWheel = (input: WheelInput) => Promise<unknown> | void;

/** WheelEvent.DOM_DELTA_LINE and DOM_DELTA_PAGE are expressed in CSS units, not device pixels. */
export function wheelPixels(dx: number, dy: number, mode: number, line: number, width: number, height: number): [number, number] {
  if (mode === 1) return [dx * line, dy * line];
  if (mode === 2) return [dx * width, dy * height];
  return [dx, dy];
}

// Overlap a pair of local dispatches. Four remote credits cover two 60 Hz frames
// of round-trip delay on a 120 Hz display. Merge excess motion instead of replaying it.
const LOCAL_WHEEL_CREDIT = 2;
const REMOTE_WHEEL_CREDIT = 4;
// Keep the existing display-paced limits for OS windows, VPN, WebRTC and relay.
const DIRECT_WHEEL_INTERVAL_MS = 8;
const RELAY_WHEEL_INTERVAL_MS = 28;
// Allow a full 30 Hz display interval (two 60 Hz frames) before draining input
// without a paint. WebKit can suspend rAF while still delivering wheel events.
const WHEEL_FRAME_DEADLINE_MS = Math.ceil(1000 / 30);

function mergeWheel(previous: WheelInput | undefined, next: WheelInput): WheelInput {
  return previous
    ? { ...next, deltaX: previous.deltaX + next.deltaX, deltaY: previous.deltaY + next.deltaY }
    : next;
}

/** One accumulated delta at the latest pointer even if the transport stops responding. */
export function createLocalWheelQueue() {
  let active = 0;
  let generation = 0;
  let pending: { input: WheelInput; send: SendWheel; capacity: number } | undefined;
  const drain = async () => {
    if (!pending || active >= pending.capacity) return;
    const { input, send } = pending;
    pending = undefined;
    if (!input.deltaX && !input.deltaY) return;
    const owner = generation;
    active++;
    try {
      await send(input);
    } catch {
      // A failed RPC may have reached the browser. Never replay its delta.
    } finally {
      if (generation === owner) {
        active--;
        if (pending) void drain();
      }
    }
  };
  return {
    push(input: WheelInput, send: SendWheel, capacity = LOCAL_WHEEL_CREDIT) {
      if (!Number.isFinite(input.deltaX) || !Number.isFinite(input.deltaY)) return;
      pending = { input: mergeWheel(pending?.input, input), send, capacity };
      if (active < capacity) void drain();
    },
    clear() {
      generation++;
      active = 0;
      pending = undefined;
    },
  };
}

/** Start browser scroll immediately on loopback and LAN. A promotion absorbs any
 * unflushed relay delta and cancels its tick, so switching paths cannot double-scroll. */
export function createStageWheelQueue(
  schedule: (fn: () => void) => number = fn => requestAnimationFrame(fn),
  cancel: (id: number) => void = id => cancelAnimationFrame(id),
) {
  const queue = createLocalWheelQueue();
  type WheelTick = { frame: number; deadline?: ReturnType<typeof setTimeout> };
  let tick: WheelTick | undefined;
  let lastSent = -Infinity;
  let pending: { input: WheelInput; send: SendWheel; transport: PortalFrameTransport; browser: boolean } | undefined;
  const cancelTick = () => {
    if (!tick) return;
    cancel(tick.frame);
    if (tick.deadline !== undefined) clearTimeout(tick.deadline);
    tick = undefined;
  };
  const scheduleTick = () => {
    if (!tick) {
      const owner: WheelTick = {
        frame: schedule(() => {
          if (tick !== owner) return;
          if (owner.deadline !== undefined) clearTimeout(owner.deadline);
          tick = undefined;
          flush();
        }),
      };
      tick = owner;
    }
    // Arm once for real queued input, never for the idle tick following a LAN
    // send. Neither an old frame nor a late timeout may drain a new tab.
    if (pending?.browser && tick.deadline === undefined) {
      const owner = tick;
      owner.deadline = setTimeout(() => {
        if (tick !== owner) return;
        cancelTick();
        flush();
      }, WHEEL_FRAME_DEADLINE_MS);
    }
  };
  const flush = () => {
    if (!pending) return;
    const { input, send, transport, browser } = pending;
    const lanBrowser = browser && transport === "lan-p2p";
    const interval = transport === "local" || lanBrowser
      ? 0
      : transport === "relay" ? RELAY_WHEEL_INTERVAL_MS : DIRECT_WHEEL_INTERVAL_MS;
    const now = performance.now();
    if (now - lastSent < interval) {
      scheduleTick();
      return;
    }
    pending = undefined;
    if (!input.deltaX && !input.deltaY) return;
    lastSent = now;
    if (browser) queue.push(input, send, REMOTE_WHEEL_CREDIT);
    else void Promise.resolve(send(input)).catch(() => {});
    if (lanBrowser) scheduleTick();
  };
  return {
    push(input: WheelInput, send: SendWheel, transport: PortalFrameTransport, browser: boolean) {
      if (!Number.isFinite(input.deltaX) || !Number.isFinite(input.deltaY)) return;
      input = mergeWheel(pending?.input, input);
      // Leading edge is immediate. Subsequent LAN samples share the next display
      // tick so a high-rate trackpad doesn't generate unseen full-screen JPEGs.
      const startLan = transport === "lan-p2p" && (tick === undefined || (pending && pending.transport !== transport));
      if (browser && (transport === "local" || startLan)) {
        cancelTick();
        pending = undefined;
        if (startLan) scheduleTick();
        queue.push(input, send, transport === "local" ? LOCAL_WHEEL_CREDIT : REMOTE_WHEEL_CREDIT);
      } else {
        pending = { input, send, transport, browser };
        scheduleTick();
      }
    },
    clear() {
      cancelTick();
      pending = undefined;
      lastSent = -Infinity;
      queue.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// 0. IME Composition Event Guard (B-UI-01)
// ---------------------------------------------------------------------------

export interface ImeKeyEventLike {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

/**
 * Returns true when a keyboard event belongs to an active CJK / IME composition
 * session (`isComposing === true` or legacy WebKit/Chromium `keyCode === 229`),
 * supporting both native `KeyboardEvent` and React `SyntheticEvent`.
 */
export function isImeComposingEvent(e: ImeKeyEventLike | null | undefined): boolean {
  if (!e) return false;
  return Boolean(
    e.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent?.isComposing ||
      e.nativeEvent?.keyCode === 229,
  );
}

// ---------------------------------------------------------------------------
// 1. Find in Page
// ---------------------------------------------------------------------------

export const FIND_IN_PAGE_DEBOUNCE_MS = 200;

export interface FindInPageState {
  open: boolean;
  query: string;
  debouncedQuery: string;
  pendingRequestId: number | null;
  activeMatch: number;
  totalMatches: number;
  hasResult: boolean;
  guestGeneration: number;
}

export function createFindInPageState(guestGeneration = 0): FindInPageState {
  return {
    open: false,
    query: "",
    debouncedQuery: "",
    pendingRequestId: null,
    activeMatch: 0,
    totalMatches: 0,
    hasResult: false,
    guestGeneration,
  };
}

export function openFindInPage(state: FindInPageState): FindInPageState {
  if (state.open) return state;
  return { ...state, open: true };
}

export function setFindQuery(state: FindInPageState, query: string): FindInPageState {
  if (!query) {
    return {
      ...state,
      query: "",
      debouncedQuery: "",
      pendingRequestId: null,
      activeMatch: 0,
      totalMatches: 0,
      hasResult: false,
    };
  }
  if (query === state.query) return state;
  return {
    ...state,
    query,
    hasResult: false,
  };
}

export function commitDebouncedFindQuery(
  state: FindInPageState,
  requestId: number,
): FindInPageState {
  if (!state.query) {
    return {
      ...state,
      debouncedQuery: "",
      pendingRequestId: null,
      activeMatch: 0,
      totalMatches: 0,
      hasResult: false,
    };
  }
  return {
    ...state,
    debouncedQuery: state.query,
    pendingRequestId: requestId,
    hasResult: false,
  };
}

export function applyFindInPageResult(
  state: FindInPageState,
  result: {
    requestId: number;
    activeMatch: number;
    totalMatches: number;
    guestGeneration?: number;
  },
): FindInPageState {
  if (!state.open) return state;
  if (state.pendingRequestId === null || result.requestId !== state.pendingRequestId) {
    return state;
  }
  if (result.guestGeneration !== undefined && result.guestGeneration !== state.guestGeneration) {
    return state;
  }

  const rawTotal =
    typeof result.totalMatches === "number" && Number.isFinite(result.totalMatches)
      ? result.totalMatches
      : 0;
  const totalMatches = Math.max(0, Math.floor(rawTotal));
  const rawActive =
    typeof result.activeMatch === "number" && Number.isFinite(result.activeMatch)
      ? result.activeMatch
      : 1;
  const activeMatch =
    totalMatches === 0
      ? 0
      : Math.min(totalMatches, Math.max(1, Math.floor(rawActive)));

  return {
    ...state,
    activeMatch,
    totalMatches,
    hasResult: true,
  };
}

export function closeFindInPage(state: FindInPageState): FindInPageState {
  return {
    ...state,
    open: false,
    pendingRequestId: null,
    activeMatch: 0,
    totalMatches: 0,
    hasResult: false,
  };
}

export function handleFindKeyAction(
  state: FindInPageState,
  event: {
    key: string;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  },
): { action: "close" | "next" | "prev" | "none"; nextState: FindInPageState } {
  if (isImeComposingEvent(event)) {
    return { action: "none", nextState: state };
  }
  if (event.key === "Escape") {
    return {
      action: "close",
      nextState: closeFindInPage(state),
    };
  }
  if (event.key === "Enter") {
    if (!state.query.trim()) {
      return { action: "none", nextState: state };
    }
    return {
      action: event.shiftKey ? "prev" : "next",
      nextState: state,
    };
  }
  return { action: "none", nextState: state };
}

export function formatFindMatchCounter(state: FindInPageState): string | null {
  if (!state.query || !state.hasResult) return null;
  if (state.totalMatches <= 0) return "No matches";
  return `${state.activeMatch} of ${state.totalMatches}`;
}

// ---------------------------------------------------------------------------
// 2. Page Zoom Controls
// ---------------------------------------------------------------------------

export const BROWSER_ZOOM_LEVELS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
] as const;

const MIN_ZOOM_FACTOR = BROWSER_ZOOM_LEVELS[0];
const MAX_ZOOM_FACTOR = BROWSER_ZOOM_LEVELS[BROWSER_ZOOM_LEVELS.length - 1]!;
const ZOOM_EPSILON = 1e-6;

export function clampZoomFactor(factor: number): number {
  if (typeof factor !== "number" || !Number.isFinite(factor)) return 1;
  return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, factor));
}

export function stepZoomFactor(
  current: number,
  direction: "in" | "out" | "reset",
): number {
  if (direction === "reset") return 1;
  const clamped = clampZoomFactor(current);
  if (direction === "in") {
    for (const level of BROWSER_ZOOM_LEVELS) {
      if (level > clamped + ZOOM_EPSILON) return level;
    }
    return MAX_ZOOM_FACTOR;
  }
  for (let i = BROWSER_ZOOM_LEVELS.length - 1; i >= 0; i -= 1) {
    const level = BROWSER_ZOOM_LEVELS[i]!;
    if (level < clamped - ZOOM_EPSILON) return level;
  }
  return MIN_ZOOM_FACTOR;
}

export function formatZoomBadge(factor: number): string {
  return `${Math.round(clampZoomFactor(factor) * 100)}%`;
}

// ---------------------------------------------------------------------------
// 3. Viewport Presets & Per-Site Color Scheme
// ---------------------------------------------------------------------------

/** Keep the first frame and subsequent measurements on the same transport budget. */
export function aiBrowserViewport(
  vp: { width: number; height: number; dpr: number },
  local: boolean,
  direct: boolean,
) {
  return {
    width: Math.max(320, Math.min(local ? 3840 : direct ? 2560 : 1280, Math.round(vp.width))),
    height: Math.max(240, Math.min(local ? 2160 : direct ? 1600 : 900, Math.round(vp.height))),
    dpr: Math.min(local ? 2 : direct ? 1.5 : 1, Math.max(1, vp.dpr || 1)),
  };
}

export interface ViewportPreset {
  id: string;
  width: number;
  height: number;
  mobile: boolean;
}

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "mobile-s", width: 320, height: 568, mobile: true },
  { id: "mobile-m", width: 375, height: 667, mobile: true },
  { id: "mobile-l", width: 425, height: 812, mobile: true },
  { id: "tablet", width: 768, height: 1024, mobile: true },
  { id: "laptop", width: 1024, height: 768, mobile: false },
  { id: "laptop-l", width: 1440, height: 900, mobile: false },
  { id: "desktop", width: 1920, height: 1080, mobile: false },
];

export function resolveViewportPreset(
  presetId: string | null | undefined,
): ViewportPreset | null {
  if (!presetId || presetId === "default") return null;
  const found = VIEWPORT_PRESETS.find((p) => p.id === presetId);
  return found ? { ...found } : null;
}

export function formatViewportSizeBadge(preset: { width: number; height: number }): string {
  return `${preset.width} × ${preset.height}`;
}

export type SiteColorScheme = "match" | "light" | "dark";

export function normalizeSiteColorScheme(value: unknown): SiteColorScheme {
  if (value === "light" || value === "dark") return value;
  return "match";
}

export function setSiteColorScheme(
  map: Record<string, SiteColorScheme>,
  siteOrigin: string,
  scheme: SiteColorScheme,
): Record<string, SiteColorScheme> {
  const key = siteOrigin.trim();
  if (!key) return map;
  const normalized = normalizeSiteColorScheme(scheme);
  const next: Record<string, SiteColorScheme> = { ...map };
  if (normalized === "match") {
    delete next[key];
  } else {
    next[key] = normalized;
  }
  return next;
}

export function getSiteColorScheme(
  map: Record<string, SiteColorScheme>,
  siteOrigin: string,
): SiteColorScheme {
  return normalizeSiteColorScheme(map[siteOrigin.trim()]);
}

// ---------------------------------------------------------------------------
// 4. Browser History Store
// ---------------------------------------------------------------------------

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  visitedAt: number;
  visitCount: number;
  faviconUrl?: string | null;
}

export interface BrowserHistoryState {
  entries: BrowserHistoryEntry[];
  lastRemoved: BrowserHistoryEntry | null;
}

export type BrowserHistoryDayGroup = "today" | "yesterday" | "older";
export type BrowserHistoryClearRange = "last-hour" | "today" | "all";
/** Shared history retains the same bound on disk and in memory. */
export const BROWSER_HISTORY_LIMIT = 500;
const DAY_MS = 86_400_000, HOUR_MS = 3_600_000;

function startOfDayEpochMs(epochMs: number, tzOffsetMinutes: number): number {
  const safeEpoch = Number.isFinite(epochMs) ? epochMs : Date.now();
  const safeTz = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  const offsetMs = safeTz * 60_000;
  const shifted = safeEpoch + offsetMs;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return dayStartShifted - offsetMs;
}

function isRecordableHistoryUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

export function createBrowserHistoryState(
  initial?: BrowserHistoryEntry[],
): BrowserHistoryState {
  return {
    entries: initial ? initial.map((e) => ({ ...e })) : [],
    lastRemoved: null,
  };
}

export function recordHistoryVisit(
  state: BrowserHistoryState,
  visit: { url: string; title?: string; visitedAt: number; faviconUrl?: string | null },
  maxEntries = BROWSER_HISTORY_LIMIT,
): BrowserHistoryState {
  const url = typeof visit.url === "string" ? visit.url.trim() : "";
  if (!isRecordableHistoryUrl(url)) {
    return state;
  }

  const visitedAt = Number.isFinite(visit.visitedAt) ? visit.visitedAt : Date.now();
  const existingIdx = state.entries.findIndex((e) => e.url === url);
  const existing = existingIdx >= 0 ? state.entries[existingIdx] : undefined;

  const prevCount =
    existing && Number.isFinite(existing.visitCount) && existing.visitCount >= 0
      ? Math.floor(existing.visitCount)
      : 0;
  const entry: BrowserHistoryEntry = {
    url,
    title: (visit.title?.trim() || existing?.title || url),
    visitedAt,
    visitCount: prevCount + 1,
    ...(visit.faviconUrl !== undefined
      ? { faviconUrl: visit.faviconUrl }
      : existing?.faviconUrl !== undefined
        ? { faviconUrl: existing.faviconUrl }
        : {}),
  };

  const remaining =
    existingIdx >= 0
      ? state.entries.filter((_, idx) => idx !== existingIdx)
      : state.entries;

  const merged = [entry, ...remaining].sort((a, b) => b.visitedAt - a.visitedAt);
  const safeMax = Number.isFinite(maxEntries) ? maxEntries : BROWSER_HISTORY_LIMIT;
  const limit = Math.max(1, Math.floor(safeMax));

  return {
    entries: merged.slice(0, limit),
    lastRemoved: state.lastRemoved,
  };
}

export function searchHistoryEntries(
  state: BrowserHistoryState,
  query: string,
): BrowserHistoryEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return state.entries;
  return state.entries.filter(
    (entry) =>
      entry.title.toLowerCase().includes(q) || entry.url.toLowerCase().includes(q),
  );
}

export function groupHistoryEntriesByDay(
  entries: readonly BrowserHistoryEntry[],
  nowMs: number,
  tzOffsetMinutes = 0,
): Array<{ group: BrowserHistoryDayGroup; entries: BrowserHistoryEntry[] }> {
  const todayStart = startOfDayEpochMs(nowMs, tzOffsetMinutes);
  const yesterdayStart = todayStart - DAY_MS;

  const today: BrowserHistoryEntry[] = [];
  const yesterday: BrowserHistoryEntry[] = [];
  const older: BrowserHistoryEntry[] = [];

  for (const entry of entries) {
    if (entry.visitedAt >= todayStart) {
      today.push(entry);
    } else if (entry.visitedAt >= yesterdayStart) {
      yesterday.push(entry);
    } else {
      older.push(entry);
    }
  }

  const out: Array<{ group: BrowserHistoryDayGroup; entries: BrowserHistoryEntry[] }> = [];
  if (today.length > 0) out.push({ group: "today", entries: today });
  if (yesterday.length > 0) out.push({ group: "yesterday", entries: yesterday });
  if (older.length > 0) out.push({ group: "older", entries: older });
  return out;
}

export function removeHistoryEntry(
  state: BrowserHistoryState,
  url: string,
): BrowserHistoryState {
  const target = state.entries.find((e) => e.url === url);
  if (!target) return state;
  return {
    entries: state.entries.filter((e) => e.url !== url),
    lastRemoved: { ...target },
  };
}

export function undoRemoveHistoryEntry(state: BrowserHistoryState): BrowserHistoryState {
  if (!state.lastRemoved) return state;
  const restored = state.lastRemoved;
  const withoutDup = state.entries.filter((e) => e.url !== restored.url);
  const merged = [restored, ...withoutDup].sort((a, b) => b.visitedAt - a.visitedAt);
  return {
    entries: merged,
    lastRemoved: null,
  };
}

export function clearHistoryRange(
  state: BrowserHistoryState,
  range: BrowserHistoryClearRange,
  nowMs: number,
  tzOffsetMinutes = 0,
): BrowserHistoryState {
  if (range === "all") {
    return { entries: [], lastRemoved: null };
  }
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff =
    range === "last-hour"
      ? safeNow - HOUR_MS
      : startOfDayEpochMs(safeNow, tzOffsetMinutes);
  return {
    entries: state.entries.filter((e) => e.visitedAt < cutoff),
    lastRemoved: null,
  };
}

// ---------------------------------------------------------------------------
// 5. Omnibox Address Normalization & Suggestion Ranking
// ---------------------------------------------------------------------------

export type BrowserSearchEngine = "bing" | "google" | "baidu" | "duckduckgo";

export interface OmniboxSuggestion {
  kind: "open-tab" | "history" | "navigate" | "search";
  url: string;
  title: string;
  tabId?: string;
  score: number;
}

const LOCAL_HOST_INPUT_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?$/i;
const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function buildSearchUrl(query: string, searchEngine: BrowserSearchEngine): string {
  const encoded = encodeURIComponent(query);
  switch (searchEngine) {
    case "google":
      return `https://www.google.com/search?q=${encoded}`;
    case "baidu":
      return `https://www.baidu.com/s?wd=${encoded}`;
    case "duckduckgo":
      return `https://duckduckgo.com/?q=${encoded}`;
    case "bing":
    default:
      return `https://www.bing.com/search?q=${encoded}`;
  }
}

export function normalizeBrowserAddress(
  input: string,
  searchEngine: BrowserSearchEngine = "bing",
): { url: string; kind: "navigate" | "search" } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (LOCAL_HOST_INPUT_RE.test(trimmed)) {
    try {
      const parsed = new URL(`http://${trimmed}`);
      return { url: parsed.toString(), kind: "navigate" };
    } catch {
      return { url: buildSearchUrl(trimmed, searchEngine), kind: "search" };
    }
  }

  const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "file") {
      try {
        const parsed = new URL(trimmed);
        return { url: parsed.toString(), kind: "navigate" };
      } catch {
        return { url: buildSearchUrl(trimmed, searchEngine), kind: "search" };
      }
    }
    if (trimmed.toLowerCase() === "about:blank") {
      return { url: "about:blank", kind: "navigate" };
    }
    // Never navigate to javascript:, data:, blob:, or other unsafe schemes
    return { url: buildSearchUrl(trimmed, searchEngine), kind: "search" };
  }

  if (trimmed.includes(".") && !/\s/.test(trimmed)) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      if (parsed.hostname && parsed.hostname.includes(".")) {
        return { url: parsed.toString(), kind: "navigate" };
      }
    } catch {
      // fall through to search
    }
  }

  return { url: buildSearchUrl(trimmed, searchEngine), kind: "search" };
}

function scoreOmniboxMatch(
  url: string,
  title: string,
  qLower: string,
  baseScore: number,
  bonus = 0,
): number | null {
  if (!qLower) return baseScore + bonus;
  const uLower = url.toLowerCase();
  const tLower = title.toLowerCase();
  if (uLower === qLower) return baseScore + 120 + bonus;
  if (uLower.startsWith(qLower) || tLower.startsWith(qLower)) return baseScore + 70 + bonus;
  if (uLower.includes(qLower) || tLower.includes(qLower)) return baseScore + 35 + bonus;
  return null;
}

export function rankOmniboxSuggestions(args: {
  query: string;
  openTabs: ReadonlyArray<{ tabId: string; url: string; title: string }>;
  history: readonly BrowserHistoryEntry[];
  searchEngine?: BrowserSearchEngine;
  limit?: number;
}): OmniboxSuggestion[] {
  const { query, openTabs, history, searchEngine = "bing", limit = 8 } = args;
  const trimmed = query.trim();
  const qLower = trimmed.toLowerCase();
  const seenUrls = new Set<string>();
  const suggestions: OmniboxSuggestion[] = [];

  for (const tab of openTabs) {
    if (!tab.url || (tab.url === "about:blank" && qLower !== "about:blank")) continue;
    if (seenUrls.has(tab.url)) continue;
    const score = scoreOmniboxMatch(tab.url, tab.title || "", qLower, 1000);
    if (score === null) continue;
    seenUrls.add(tab.url);
    suggestions.push({
      kind: "open-tab",
      url: tab.url,
      title: tab.title || tab.url,
      tabId: tab.tabId,
      score,
    });
  }

  for (const entry of history) {
    if (!entry.url || seenUrls.has(entry.url)) continue;
    const safeVisitCount =
      typeof entry.visitCount === "number" && Number.isFinite(entry.visitCount)
        ? Math.max(0, entry.visitCount)
        : 0;
    const freqBonus = Math.min(50, safeVisitCount * 2);
    const score = scoreOmniboxMatch(entry.url, entry.title || "", qLower, 500, freqBonus);
    if (score === null) continue;
    seenUrls.add(entry.url);
    suggestions.push({
      kind: "history",
      url: entry.url,
      title: entry.title || entry.url,
      score,
    });
  }

  const primary = normalizeBrowserAddress(trimmed, searchEngine);
  if (primary && !seenUrls.has(primary.url)) {
    seenUrls.add(primary.url);
    suggestions.push({
      kind: primary.kind,
      url: primary.url,
      title: trimmed,
      score: primary.kind === "navigate" ? 400 : 200,
    });
  }

  suggestions.sort((a, b) => b.score - a.score);
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 8;
  return suggestions.slice(0, safeLimit);
}

// ---------------------------------------------------------------------------
// 6. Responsive Toolbar Overflow with Hysteresis
// ---------------------------------------------------------------------------

export const TOOLBAR_MIN_ADDRESS_WIDTH = 120;

export const DEFAULT_TOOLBAR_OVERFLOW_STAGES = [
  "import-label",
  "import",
  "external",
  "devtools",
  "draw",
  "grab",
  "annotate",
] as const;

export interface ToolbarOverflowState {
  level: number;
  measuredWidths: Record<number, number>;
  pendingMeasurement: { level: number; addressWidth: number; overflow: number } | null;
}

const FALLBACK_STAGE_WIDTH_PX = 36;

export function createToolbarOverflowState(): ToolbarOverflowState {
  return {
    level: 0,
    measuredWidths: {},
    pendingMeasurement: null,
  };
}

export function stepToolbarOverflow(
  state: ToolbarOverflowState,
  measurement: { addressWidth: number; overflow: number },
  stages: readonly string[] = DEFAULT_TOOLBAR_OVERFLOW_STAGES,
): ToolbarOverflowState {
  const maxLevel = stages.length;
  const addressWidth = Number.isFinite(measurement.addressWidth) ? measurement.addressWidth : 0;
  const overflow = Number.isFinite(measurement.overflow) ? Math.max(0, measurement.overflow) : 0;

  let level = Math.max(0, Math.min(maxLevel, state.level));
  let measuredWidths = state.measuredWidths;
  let pendingMeasurement = state.pendingMeasurement;

  if (pendingMeasurement !== null) {
    const reclaimed =
      addressWidth - pendingMeasurement.addressWidth + (pendingMeasurement.overflow - overflow);
    const recorded =
      reclaimed > 0
        ? reclaimed
        : (measuredWidths[pendingMeasurement.level] ?? FALLBACK_STAGE_WIDTH_PX);
    measuredWidths = {
      ...measuredWidths,
      [pendingMeasurement.level]: recorded,
    };
    pendingMeasurement = null;
  }

  const needsCollapse = addressWidth < TOOLBAR_MIN_ADDRESS_WIDTH || overflow > 0;
  if (needsCollapse) {
    if (level < maxLevel) {
      pendingMeasurement = {
        level,
        addressWidth,
        overflow,
      };
      level += 1;
    }
    return { level, measuredWidths, pendingMeasurement };
  }

  if (level > 0) {
    const prevStageIdx = level - 1;
    const headroom = addressWidth - TOOLBAR_MIN_ADDRESS_WIDTH;
    const restoreThreshold = measuredWidths[prevStageIdx] ?? FALLBACK_STAGE_WIDTH_PX;
    if (headroom >= restoreThreshold) {
      level = prevStageIdx;
    }
  }

  return { level, measuredWidths, pendingMeasurement };
}

export function getCollapsedToolbarStages(
  state: ToolbarOverflowState,
  stages: readonly string[] = DEFAULT_TOOLBAR_OVERFLOW_STAGES,
): Set<string> {
  const count = Math.max(0, Math.min(state.level, stages.length));
  return new Set(stages.slice(0, count));
}

// ---------------------------------------------------------------------------
// 7. Load-Error Classification & Retry Backoff
// ---------------------------------------------------------------------------

export const LOAD_RETRY_BACKOFF_MS = [1000, 1000, 2000, 3000, 5000] as const;

export type BrowserLoadFailureKind =
  | "dev-server-not-running"
  | "connection-refused"
  | "dns-not-found"
  | "offline"
  | "timeout"
  | "connection-reset"
  | "certificate-error"
  | "blocked"
  | "guest-crashed"
  | "unknown";

export interface BrowserLoadFailureClassification {
  kind: BrowserLoadFailureKind;
  autoRetryable: boolean;
  canProceedUnsafe: boolean;
  host: string;
}

export function nextLoadRetryDelayMs(attemptIndex: number): number {
  const idx = Number.isFinite(attemptIndex)
    ? Math.max(0, Math.min(LOAD_RETRY_BACKOFF_MS.length - 1, Math.floor(attemptIndex)))
    : 0;
  return LOAD_RETRY_BACKOFF_MS[idx]!;
}

function parseFailureHost(url?: string): { host: string; isLocal: boolean } {
  if (!url) return { host: "", isLocal: false };
  try {
    const parsed = new URL(url);
    const host = parsed.host || parsed.hostname || "";
    const hn = parsed.hostname.toLowerCase();
    const isLocal =
      hn === "localhost" ||
      hn === "127.0.0.1" ||
      hn === "::1" ||
      hn === "[::1]" ||
      hn.endsWith(".localhost") ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hn);
    return { host, isLocal };
  } catch {
    return { host: "", isLocal: false };
  }
}

export function classifyBrowserLoadFailure(input: {
  errorCode?: number;
  errorDescription?: string;
  url?: string;
}): BrowserLoadFailureClassification {
  const code = input.errorCode;
  const desc = (input.errorDescription ?? "").toUpperCase();
  const { host, isLocal } = parseFailureHost(input.url);

  if (
    code === -10000 ||
    desc.includes("GUEST_CRASHED") ||
    desc.includes("RENDER_PROCESS_GONE") ||
    desc.includes("CRASHED")
  ) {
    return { kind: "guest-crashed", autoRetryable: false, canProceedUnsafe: false, host };
  }

  if (
    (code !== undefined && code <= -200 && code >= -299) ||
    desc.includes("ERR_CERT") ||
    desc.includes("ERR_SSL") ||
    desc.includes("CERTIFICATE")
  ) {
    return { kind: "certificate-error", autoRetryable: false, canProceedUnsafe: true, host };
  }

  if (code === -106 || desc.includes("ERR_INTERNET_DISCONNECTED") || desc.includes("OFFLINE")) {
    return { kind: "offline", autoRetryable: true, canProceedUnsafe: false, host };
  }

  if (code === -102 || desc.includes("ERR_CONNECTION_REFUSED")) {
    return isLocal
      ? { kind: "dev-server-not-running", autoRetryable: true, canProceedUnsafe: false, host }
      : { kind: "connection-refused", autoRetryable: false, canProceedUnsafe: false, host };
  }

  if (code === -105 || code === -137 || desc.includes("ERR_NAME_NOT_RESOLVED") || desc.includes("DNS")) {
    return { kind: "dns-not-found", autoRetryable: false, canProceedUnsafe: false, host };
  }

  if (code === -118 || code === -7 || desc.includes("TIMED_OUT") || desc.includes("TIMEOUT")) {
    return { kind: "timeout", autoRetryable: true, canProceedUnsafe: false, host };
  }

  if (
    code === -101 ||
    code === -100 ||
    desc.includes("ERR_CONNECTION_RESET") ||
    desc.includes("ERR_CONNECTION_CLOSED") ||
    desc.includes("ERR_CONNECTION_ABORTED")
  ) {
    return { kind: "connection-reset", autoRetryable: true, canProceedUnsafe: false, host };
  }

  if (
    code === -20 ||
    code === -21 ||
    code === -22 ||
    code === -27 ||
    desc.includes("ERR_BLOCKED") ||
    desc.includes("ERR_ACCESS_DENIED")
  ) {
    return { kind: "blocked", autoRetryable: false, canProceedUnsafe: false, host };
  }

  return { kind: "unknown", autoRetryable: false, canProceedUnsafe: false, host };
}

// ---------------------------------------------------------------------------
// 8. Browser Keyboard Shortcut Matcher
// ---------------------------------------------------------------------------

export interface BrowserShortcutEvent {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isEditableTarget?: boolean;
  hasNonCollapsedSelection?: boolean;
  markupActive?: boolean;
}

export function matchBrowserShortcut(
  event: BrowserShortcutEvent,
  platform: "darwin" | "win32" | "linux",
): string | null {
  if (event.isEditableTarget) return null;

  const isMac = platform === "darwin";
  const meta = Boolean(event.metaKey);
  const ctrl = Boolean(event.ctrlKey);
  const shift = Boolean(event.shiftKey);
  const alt = Boolean(event.altKey);
  const key = event.key;
  const lower = key.toLowerCase();

  // Windows / Linux Alt-based shortcuts
  if (!isMac && alt && !ctrl && !meta) {
    if (!shift && key === "ArrowLeft") return "browser.back";
    if (!shift && key === "ArrowRight") return "browser.forward";
    if (shift && (lower === "n" || event.code === "KeyN")) {
      if (event.repeat || event.markupActive) return null;
      return "browser.annotateElement";
    }
    return null;
  }

  const mod = isMac ? meta && !ctrl : ctrl && !meta;
  if (!mod) return null;

  // Mod + Alt + Digit1..Digit9 -> jump to browser subtab (uses event.code for macOS Option symbols)
  if (alt) {
    if (!shift && typeof event.code === "string") {
      const digitMatch = /^Digit([1-9])$/.exec(event.code);
      if (digitMatch) {
        return `browser.selectSubTab:${digitMatch[1]}`;
      }
    }
    return null;
  }

  if (!shift) {
    if (lower === "l") return "browser.focusAddressBar";
    if (lower === "f") return "browser.find";
    if (lower === "r") return "browser.reload";
    if (isMac && (key === "[" || key === "ArrowLeft")) return "browser.back";
    if (isMac && (key === "]" || key === "ArrowRight")) return "browser.forward";
    if (isMac && lower === "y") return "browser.showHistory";
    if (!isMac && lower === "h") return "browser.showHistory";
    if (key === "=" || key === "+") return "browser.zoomIn";
    if (key === "-") return "browser.zoomOut";
    if (key === "0") return "browser.zoomReset";
    if (lower === "c") {
      if (event.hasNonCollapsedSelection || event.repeat || event.markupActive) {
        return null;
      }
      return "browser.grabElement";
    }
    return null;
  }

  // Mod + Shift bindings
  if (lower === "r") return "browser.hardReload";
  if (key === "+" || key === "=") return "browser.zoomIn";
  if (isMac && lower === "c") {
    if (event.repeat || event.markupActive) return null;
    return "browser.annotateElement";
  }

  return null;
}

// ---------------------------------------------------------------------------
// 9. Legacy-UA Downgrade Redirect Detection & Loop-Guarded Recovery
// ---------------------------------------------------------------------------

export interface DowngradeRecoveryInput {
  currentUrl: string;
  previousUrl?: string | null;
  attemptCount: number;
  maxAttempts?: number;
}

export interface DowngradeRecoveryOutput {
  action: "recover" | "none";
  targetUrl?: string;
  clearHttpCache: boolean;
  nextAttemptCount: number;
}

const BILIBILI_DOWNGRADE_PATH_RE = /^\/blackboard\/fe\/activity-cjjbuad7xw\.html\/?$/i;
const GENERIC_DOWNGRADE_PATH_RE =
  /^\/(?:unsupported[-_]?browser|browser[-_]?(?:unsupported|not[-_]?supported|outdated|upgrade|too[-_]?old)|outdated[-_]?browser|upgrade[-_]?browser|low[-_]?version)(?:\.html?)?\/?$/i;
const DOWNGRADE_REDIRECT_PARAMS = ["redirect", "from", "return_url", "returnUrl", "target", "url"] as const;

function parseHttpUrl(rawUrl: string | null | undefined): URL | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function isBilibiliHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "bilibili.com" || lower.endsWith(".bilibili.com");
}

function registrableSiteKey(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join(".");
  if (/^(?:co|com|org|net|gov|edu|ac)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function isLegacyUaDowngradeUrl(rawUrl: string): boolean {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return false;
  if (isBilibiliHost(parsed.hostname) && BILIBILI_DOWNGRADE_PATH_RE.test(parsed.pathname)) {
    return true;
  }
  if (GENERIC_DOWNGRADE_PATH_RE.test(parsed.pathname)) {
    return true;
  }
  return false;
}

export function recoverLegacyUaDowngradeUrl(rawUrl: string): string | null {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return null;

  if (isBilibiliHost(parsed.hostname) && BILIBILI_DOWNGRADE_PATH_RE.test(parsed.pathname)) {
    return "https://www.bilibili.com/";
  }

  if (!GENERIC_DOWNGRADE_PATH_RE.test(parsed.pathname)) {
    return null;
  }

  for (const key of DOWNGRADE_REDIRECT_PARAMS) {
    const candidate = parsed.searchParams.get(key);
    if (!candidate) continue;
    const target = parseHttpUrl(candidate);
    if (target && !isLegacyUaDowngradeUrl(target.toString())) {
      return target.toString();
    }
  }

  return `${parsed.origin}/`;
}

export function resolveDowngradeRecoveryAction(
  input: DowngradeRecoveryInput,
): DowngradeRecoveryOutput {
  const attemptCount = Number.isFinite(input.attemptCount)
    ? Math.max(0, Math.floor(input.attemptCount))
    : 0;
  const maxAttempts =
    input.maxAttempts !== undefined && Number.isFinite(input.maxAttempts)
      ? Math.max(0, Math.floor(input.maxAttempts))
      : 1;

  const currentParsed = parseHttpUrl(input.currentUrl);
  if (!currentParsed || !isLegacyUaDowngradeUrl(input.currentUrl)) {
    return {
      action: "none",
      clearHttpCache: false,
      nextAttemptCount: attemptCount,
    };
  }

  if (attemptCount >= maxAttempts) {
    return {
      action: "none",
      clearHttpCache: false,
      nextAttemptCount: attemptCount,
    };
  }

  let targetUrl: string | null = null;
  const prevParsed = parseHttpUrl(input.previousUrl);
  if (
    prevParsed &&
    !isLegacyUaDowngradeUrl(prevParsed.toString()) &&
    registrableSiteKey(prevParsed.hostname) === registrableSiteKey(currentParsed.hostname)
  ) {
    targetUrl = prevParsed.toString();
  }

  if (!targetUrl) {
    targetUrl = recoverLegacyUaDowngradeUrl(input.currentUrl);
  }

  if (!targetUrl || isLegacyUaDowngradeUrl(targetUrl)) {
    return {
      action: "none",
      clearHttpCache: false,
      nextAttemptCount: attemptCount,
    };
  }

  return {
    action: "recover",
    targetUrl,
    clearHttpCache: true,
    nextAttemptCount: attemptCount + 1,
  };
}
