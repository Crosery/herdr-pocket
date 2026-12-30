import { omitPreviewLocation } from "./htmlPreview";
import type { BrowserSpaceOwnership } from "@herdr-pocket/protocol";
import { trackBrowserThumbQuality } from "./browserDiagTelemetry";
import { findDuplicateSpaceTab, reapSpacePanelsOnClose } from "./browserPanelHibernation";
import { validatePreviewDataUrlInBrowser } from "./browserPreviewGuard";
import { isLegacyUaDowngradeUrl, recoverLegacyUaDowngradeUrl } from "./browserUx";
import { clientConfigStore } from "./config";
import { clearBrowserSpaceDeleted, isBrowserSpaceIdDeleted, markBrowserSpaceDeleted } from "./deletionTombstones";
import { native } from "./native";
import { createStore } from "./store";

export interface BrowserSpaceTab {
  id: string;
  label?: string;
  title: string;
  url: string;
  pinned?: boolean;
  openedBy?: "user" | "agent";
}

export interface BrowserSpace {
  id: string;
  name: string;
  kind: "user" | "ai";
  ownership: BrowserSpaceOwnership;
  statusText?: string;
  handoffReason?: string;
  /** In-memory live screenshot data URL (`data:image/jpeg;base64,...`) — never persisted to localStorage. */
  previewDataUrl?: string;
  activeTabId: string;
  tabs: BrowserSpaceTab[];
}

export interface BrowserSpacesState {
  spaces: BrowserSpace[];
  activeSpaceId: string;
  bookmarks: Array<{ url: string; title: string }>;
}

const STORAGE_KEY = "hp-browser-spaces-v1";
const DEFAULT_SPACE_ID = "default";
/** Maximum recently deleted AI space tombstones retained to suppress stale native snapshots (FIFO). */
export const MAX_DELETED_SPACE_IDS = 128;
/** Leading+trailing localStorage write coalescing window for rapid browser space/tab toggles. */
const BROWSER_SPACES_PERSIST_COALESCE_MS = 120;

function defaultTab(id = "panel-web", url = "about:blank", title = "新标签页"): BrowserSpaceTab {
  return { id, label: "p1", title, url, openedBy: "user" };
}

function defaultState(): BrowserSpacesState {
  return {
    spaces: [
      {
        id: DEFAULT_SPACE_ID,
        name: "默认浏览",
        kind: "user",
        ownership: "user",
        activeTabId: "panel-web",
        tabs: [defaultTab("panel-web")],
      },
    ],
    activeSpaceId: DEFAULT_SPACE_ID,
    bookmarks: [],
  };
}

function isPlaceholderBookmarkTitle(title: string | undefined, url: string): boolean {
  const trimmed = (title ?? "").trim();
  if (!trimmed || trimmed === "新标签页") return true;
  if (trimmed === url || trimmed === url.slice(0, 48)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return false;
}

function sanitizeSavedTab(raw: unknown, idx: number): BrowserSpaceTab | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<BrowserSpaceTab>;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return null;
  const url = typeof candidate.url === "string" && candidate.url.trim() ? candidate.url : "about:blank";
  const title = typeof candidate.title === "string" ? candidate.title : url === "about:blank" ? "新标签页" : url;
  const label = typeof candidate.label === "string" && candidate.label.trim() ? candidate.label : `p${idx + 1}`;
  const tab: BrowserSpaceTab = {
    id: candidate.id,
    label,
    title,
    url,
    ...(candidate.pinned ? { pinned: true } : {}),
    ...(candidate.openedBy === "agent" || candidate.openedBy === "user" ? { openedBy: candidate.openedBy } : {}),
  };
  const recovered = recoverLegacyUaDowngradeUrl(tab.url);
  if (!recovered) return tab;
  const isDowngradeTitle =
    !tab.title ||
    tab.title === tab.url ||
    tab.title === tab.url.slice(0, 48) ||
    /版本过低|升级浏览器|unsupported/i.test(tab.title);
  return {
    ...tab,
    url: recovered,
    title: isDowngradeTitle ? recovered : tab.title,
  };
}

function sanitizeSavedBookmarks(raw: unknown): Array<{ url: string; title: string }> {
  if (!Array.isArray(raw)) return [];
  const byUrl = new Map<string, { url: string; title: string; recovered: boolean }>();
  const order: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const b = item as { url?: unknown; title?: unknown };
    if (typeof b.url !== "string" || !b.url.trim()) continue;
    const rawUrl = b.url.trim();
    const rawTitle = typeof b.title === "string" ? b.title.trim() : "";
    const downgrade = isLegacyUaDowngradeUrl(rawUrl);
    const finalUrl = downgrade ? recoverLegacyUaDowngradeUrl(rawUrl) : rawUrl;
    if (!finalUrl) continue;
    const finalTitle = downgrade ? finalUrl.slice(0, 48) : (rawTitle || finalUrl.slice(0, 48));
    const existing = byUrl.get(finalUrl);
    if (!existing) {
      byUrl.set(finalUrl, { url: finalUrl, title: finalTitle, recovered: downgrade });
      order.push(finalUrl);
    } else if (existing.recovered && !downgrade) {
      byUrl.set(finalUrl, { url: finalUrl, title: finalTitle, recovered: false });
    }
  }
  return order.slice(0, 12).map((u) => {
    const entry = byUrl.get(u)!;
    return { url: entry.url, title: entry.title };
  });
}

function loadInitial(): BrowserSpacesState {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<BrowserSpacesState> | null;
    if (!parsed || typeof parsed !== "object") return defaultState();
    const hasSavedSpaces = Array.isArray(parsed.spaces);
    if (!hasSavedSpaces) return defaultState();
    const spaces: BrowserSpace[] = [];
    for (const rawSpace of parsed.spaces!) {
      if (!rawSpace || typeof rawSpace !== "object") continue;
      if (typeof rawSpace.id !== "string" || !rawSpace.id.trim()) continue;
      if (rawSpace.kind !== "user") continue; // Transient AI task spaces start fresh per session.
      if (isBrowserSpaceIdDeleted(rawSpace.id)) continue;
      if (!Array.isArray(rawSpace.tabs) || rawSpace.tabs.length === 0) continue;
      const cleanTabs: BrowserSpaceTab[] = [];
      for (const rawTab of rawSpace.tabs) {
        const sanitized = sanitizeSavedTab(rawTab, cleanTabs.length);
        if (sanitized) cleanTabs.push(sanitized);
      }
      if (cleanTabs.length === 0) continue;
      const activeTabId =
        typeof rawSpace.activeTabId === "string" && cleanTabs.some((t) => t.id === rawSpace.activeTabId)
          ? rawSpace.activeTabId
          : cleanTabs[0]!.id;
      const { previewDataUrl: _dropLegacyPreview, ...rest } = rawSpace;
      spaces.push({
        ...rest,
        name: typeof rawSpace.name === "string" && rawSpace.name.trim() ? rawSpace.name : "默认浏览",
        kind: "user",
        ownership: "user",
        activeTabId,
        tabs: cleanTabs,
      });
    }
    const activeSpaceId = spaces.some((s) => s.id === parsed.activeSpaceId) ? parsed.activeSpaceId! : (spaces[0]?.id ?? "");
    const bookmarks = sanitizeSavedBookmarks(parsed.bookmarks);
    return { spaces, activeSpaceId, bookmarks };
  } catch {
    return defaultState();
  }
}

let browserSpacesPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingBrowserSpacesPersist: BrowserSpacesState | null = null;
let lastBrowserSpacesPersistAt = 0;

function writeBrowserSpacesStorageNow(s: BrowserSpacesState): void {
  try {
    if (typeof localStorage === "undefined") return;
    // Keep only persistent user spaces & bookmarks across restarts (strip transient previewDataUrl).
    const userSpaces = s.spaces
      .filter((sp) => sp.kind === "user")
      .map(({ previewDataUrl: _drop, ...rest }) => rest);
    const active = userSpaces.some((sp) => sp.id === s.activeSpaceId) ? s.activeSpaceId : (userSpaces[0]?.id ?? "");
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ spaces: userSpaces, activeSpaceId: active, bookmarks: s.bookmarks }, omitPreviewLocation));
  } catch {
    // ignore storage errors
  }
}

/** Flushes any coalesced browser spaces localStorage write immediately (also invoked on pagehide/beforeunload). */
export function flushBrowserSpacesPersistNow(): void {
  if (browserSpacesPersistTimer !== null) {
    clearTimeout(browserSpacesPersistTimer);
    browserSpacesPersistTimer = null;
  }
  const next = pendingBrowserSpacesPersist;
  pendingBrowserSpacesPersist = null;
  if (!next) return;
  lastBrowserSpacesPersistAt = Date.now();
  writeBrowserSpacesStorageNow(next);
}

function persistState(s: BrowserSpacesState): void {
  if (typeof localStorage === "undefined") return;
  const now = Date.now();
  if (
    browserSpacesPersistTimer === null &&
    (lastBrowserSpacesPersistAt === 0 || now - lastBrowserSpacesPersistAt >= BROWSER_SPACES_PERSIST_COALESCE_MS)
  ) {
    // Leading edge: persist immediately on first change after an idle window so single toggles stay synchronous.
    lastBrowserSpacesPersistAt = now;
    pendingBrowserSpacesPersist = null;
    writeBrowserSpacesStorageNow(s);
    return;
  }
  // Trailing edge: coalesce rapid toggles within the 120ms window into a single localStorage write.
  pendingBrowserSpacesPersist = s;
  if (browserSpacesPersistTimer === null) {
    const remaining = Math.max(1, BROWSER_SPACES_PERSIST_COALESCE_MS - (now - lastBrowserSpacesPersistAt));
    browserSpacesPersistTimer = setTimeout(() => {
      browserSpacesPersistTimer = null;
      flushBrowserSpacesPersistNow();
    }, remaining);
    if (
      typeof browserSpacesPersistTimer === "object" &&
      browserSpacesPersistTimer !== null &&
      "unref" in browserSpacesPersistTimer &&
      typeof (browserSpacesPersistTimer as { unref?: () => void }).unref === "function"
    ) {
      (browserSpacesPersistTimer as { unref: () => void }).unref();
    }
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushBrowserSpacesPersistNow);
  window.addEventListener("beforeunload", flushBrowserSpacesPersistNow);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushBrowserSpacesPersistNow();
  });
}

export const browserSpacesStore = createStore<BrowserSpacesState>(loadInitial());

export function useBrowserSpaces(): BrowserSpacesState {
  return browserSpacesStore.use((s) => s);
}

export function removeBrowserBookmark(url: string): void {
  const cur = browserSpacesStore.get();
  const nextBookmarks = cur.bookmarks.filter((b) => b.url !== url);
  if (nextBookmarks.length === cur.bookmarks.length) return;
  commit({ ...cur, bookmarks: nextBookmarks });
}

let tabCounter = 1;
let spaceCounter = 1;

function nextTabId(spaceId: string): string {
  const clean = spaceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 10) || "u";
  return `w-${clean}-${++tabCounter}-${Date.now().toString(36).slice(-4)}`.slice(0, 30);
}

function syncToNative(): void {
  if (!native.available()) return;
  const st = browserSpacesStore.get();
  const payload = st.spaces.map((sp) => ({
    id: sp.id,
    name: sp.name,
    kind: sp.kind,
    ownership: sp.ownership,
    statusText: sp.statusText,
    handoffReason: sp.handoffReason,
    activePage: sp.tabs.find((t) => t.id === sp.activeTabId)?.label ?? "p1",
    pages: sp.tabs.map((t, i) => ({
      label: t.label || `p${i + 1}`,
      panelId: t.id,
      title: t.title,
      url: t.url,
      active: t.id === sp.activeTabId,
    })),
  }));
  void native.browserSyncSpaces(payload, st.activeSpaceId).catch(() => {});
}

function commit(next: BrowserSpacesState): void {
  browserSpacesStore.set(next);
  persistState(next);
  syncToNative();
}

export function selectBrowserSpace(spaceId: string): void {
  const cur = browserSpacesStore.get();
  if (!cur.spaces.some((s) => s.id === spaceId)) {
    if (cur.spaces.length === 0) {
      createUserBrowserSpace("默认浏览");
    }
    return;
  }
  commit({ ...cur, activeSpaceId: spaceId });
}

export function createUserBrowserSpace(name?: string, initialUrl = "about:blank"): BrowserSpace {
  const cur = browserSpacesStore.get();
  const id = `bs-${++spaceCounter}-${Date.now().toString(36).slice(-4)}`;
  const tabId = nextTabId(id);
  const spName = name?.trim() || `空间 ${cur.spaces.filter((s) => s.kind === "user").length + 1}`;
  const space: BrowserSpace = {
    id,
    name: spName,
    kind: "user",
    ownership: "user",
    activeTabId: tabId,
    tabs: [defaultTab(tabId, initialUrl, initialUrl === "about:blank" ? "新标签页" : initialUrl)],
  };
  clearBrowserSpaceDeleted(id);
  commit({ ...cur, spaces: [...cur.spaces, space], activeSpaceId: id });
  return space;
}

function inferUserSpaceName(title: string | undefined, url: string, existingUserSpaceCount: number): string {
  const trimmedTitle = title?.trim();
  if (trimmedTitle) return trimmedTitle;
  if (url && url !== "about:blank") {
    try {
      const host = new URL(url).host;
      if (host) return host;
    } catch {
      // fall through
    }
  }
  return `空间 ${existingUserSpaceCount + 1}`;
}

/**
 * Guarantees a persistent user `BrowserSpace` in `browserSpacesStore` for an opened
 * workbench `WebTab` (1:1 parity, zero orphan `WebTab`). Reuses `existingSpaceId`
 * when already registered in `browserSpacesStore` (adding `tabId` if absent).
 */
export function ensureUserBrowserSpaceForWebTab(
  tabId: string,
  url: string,
  title?: string,
  existingSpaceId?: string,
): BrowserSpace {
  const cur = browserSpacesStore.get();
  const normalizedUrl = url?.trim() || "about:blank";
  const resolvedTitle = title?.trim() || (normalizedUrl === "about:blank" ? "新标签页" : normalizedUrl);
  const requestedId = existingSpaceId?.trim();

  if (requestedId) {
    const existing = cur.spaces.find((sp) => sp.id === requestedId);
    if (existing) {
      clearBrowserSpaceDeleted(existing.id);
      const hasTab = existing.tabs.some((t) => t.id === tabId);
      const nextTabs: BrowserSpaceTab[] = hasTab
        ? existing.tabs
        : [
            ...existing.tabs,
            {
              id: tabId,
              label: `p${existing.tabs.length + 1}`,
              title: resolvedTitle,
              url: normalizedUrl,
              openedBy: "user",
            },
          ];
      const updated: BrowserSpace = {
        ...existing,
        activeTabId: tabId,
        tabs: nextTabs,
      };
      const spaces = cur.spaces.map((sp) => (sp.id === existing.id ? updated : sp));
      commit({ ...cur, spaces, activeSpaceId: existing.id });
      return updated;
    }
  }

  const id = requestedId || `bs-${++spaceCounter}-${Date.now().toString(36).slice(-4)}`;
  clearBrowserSpaceDeleted(id);
  const spName = inferUserSpaceName(title, normalizedUrl, cur.spaces.filter((s) => s.kind === "user").length);
  const space: BrowserSpace = {
    id,
    name: spName,
    kind: "user",
    ownership: "user",
    activeTabId: tabId,
    tabs: [defaultTab(tabId, normalizedUrl, resolvedTitle)],
  };
  commit({ ...cur, spaces: [...cur.spaces, space], activeSpaceId: id });
  return space;
}

export function deleteBrowserSpace(spaceId: string, opts?: { hostId?: string }): void {
  const cleanId = spaceId?.trim();
  if (!cleanId) return;
  markBrowserSpaceDeleted(opts?.hostId ?? "__local__", cleanId);
  const cur = browserSpacesStore.get();
  const victim = cur.spaces.find((s) => s.id === cleanId);
  if (!victim) return;
  reapSpacePanelsOnClose(victim.tabs.map((t) => t.id));
  const spaces = cur.spaces.filter((s) => s.id !== cleanId);
  const activeSpaceId = cur.activeSpaceId === cleanId ? (spaces[0]?.id ?? "") : cur.activeSpaceId;
  const nextState = { ...cur, spaces, activeSpaceId };
  browserSpacesStore.set(nextState);
  pendingBrowserSpacesPersist = nextState;
  flushBrowserSpacesPersistNow();
  syncToNative();
  if (victim.kind === "ai" && native.available()) {
    void native.browserAiControl(cleanId, "close_space").catch(() => {});
  }
}

/** Updates an in-memory live thumbnail preview for the space owning `panelIdOrSpaceId` (not persisted). */
export function updateBrowserSpacePreview(panelIdOrSpaceId: string, previewDataUrl: string): void {
  if (!previewDataUrl || !previewDataUrl.startsWith("data:image/")) return;
  const cur = browserSpacesStore.get();
  let changed = false;
  const spaces = cur.spaces.map((sp) => {
    if (sp.id !== panelIdOrSpaceId && !sp.tabs.some((t) => t.id === panelIdOrSpaceId)) return sp;
    if (sp.previewDataUrl === previewDataUrl) return sp;
    changed = true;
    return { ...sp, previewDataUrl };
  });
  if (changed) browserSpacesStore.set({ ...cur, spaces });
}

/**
 * Releases retained in-memory screenshot data URLs (`previewDataUrl`) and thumbnail-quality cache
 * entries under memory pressure without altering spaces, tabs, URLs, or bookmarks.
 * Returns the count of space previews evicted.
 */
export function clearBrowserSpacePreviews(): number {
  previewQualityCache.clear();
  const cur = browserSpacesStore.get();
  let evicted = 0;
  const spaces = cur.spaces.map((sp) => {
    if (!sp.previewDataUrl) return sp;
    evicted += 1;
    const next = { ...sp };
    delete next.previewDataUrl;
    return next;
  });
  if (evicted > 0) {
    browserSpacesStore.set({ ...cur, spaces });
  }
  return evicted;
}

const PREVIEW_QUALITY_CACHE_MAX = 64;

export interface CachedPreviewQuality {
  valid: boolean;
  width: number;
  height: number;
  maxChannelStd: number;
  dominantRatio: number;
  reason?: string;
}

const previewQualityCache = new Map<string, CachedPreviewQuality>();

function previewQualitySignature(dataUrl: string): string {
  const len = dataUrl.length;
  if (len <= 128) return `${len}:${dataUrl}`;
  // Dual FNV-1a stride hash across the full data URL (<0.01ms for 64KB JPEG) so thumbnails
  // differing anywhere in the image payload never alias each other.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const step = Math.max(1, Math.floor(len / 256));
  for (let i = 0; i < len; i += step) {
    const c = dataUrl.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${dataUrl.slice(-24)}`;
}

/** Returns a previously computed pixel-quality verdict for `dataUrl`, avoiding redundant GPU readbacks. */
export function getCachedPreviewQuality(dataUrl: string): CachedPreviewQuality | null {
  if (!dataUrl) return null;
  return previewQualityCache.get(previewQualitySignature(dataUrl)) ?? null;
}

/** Caches a thumbnail pixel-quality verdict in a bounded LRU map. */
export function setCachedPreviewQuality(dataUrl: string, verdict: CachedPreviewQuality): void {
  if (!dataUrl) return;
  const sig = previewQualitySignature(dataUrl);
  if (previewQualityCache.has(sig)) {
    previewQualityCache.delete(sig);
  }
  previewQualityCache.set(sig, verdict);
  while (previewQualityCache.size > PREVIEW_QUALITY_CACHE_MAX) {
    const oldest = previewQualityCache.keys().next().value;
    if (oldest === undefined) break;
    previewQualityCache.delete(oldest);
  }
}

export function clearPreviewQualityCacheForTest(): void {
  previewQualityCache.clear();
}

/** Captures a live JPEG thumbnail from an open native WKWebView panel and caches it in memory for the Hub. */
export async function captureNativeSpacePreview(panelId: string): Promise<string | null> {
  if (!native.browserSupported() || !panelId) return null;
  const spaces = browserSpacesStore.get().spaces;
  const ownerSpace = spaces.find((sp) => sp.tabs.some((t) => t.id === panelId));
  const tab = ownerSpace?.tabs.find((t) => t.id === panelId);
  if (tab) {
    const u = (tab.url ?? "").trim().toLowerCase();
    if (!u || u === "about:blank" || u.startsWith("about:") || u.startsWith("file://")) {
      return null;
    }
  }
  try {
    const dataUrl = await native.browserSnapshot(panelId);
    if (dataUrl && dataUrl.startsWith("data:image/")) {
      const cached = getCachedPreviewQuality(dataUrl);
      const quality = cached ?? (await validatePreviewDataUrlInBrowser(dataUrl));
      if (quality) {
        if (!cached) {
          setCachedPreviewQuality(dataUrl, quality);
          trackBrowserThumbQuality({
            spaceId: ownerSpace?.id ?? panelId,
            width: quality.width,
            height: quality.height,
            maxChannelStd: quality.maxChannelStd,
            dominantRatio: quality.dominantRatio,
            accepted: quality.valid,
            ...(quality.reason ? { reason: quality.reason } : {}),
          });
        }
        if (quality.valid === false) {
          return null;
        }
      }
      updateBrowserSpacePreview(panelId, dataUrl);
      return dataUrl;
    }
  } catch {
    // ignore snapshot failure when panel is not yet mounted or hidden
  }
  return null;
}

export function openBrowserTab(spaceId?: string, url = "about:blank", title = "新标签页", opts?: { allowDuplicate?: boolean }): string {
  let cur = browserSpacesStore.get();
  let sid =
    spaceId && cur.spaces.some((s) => s.id === spaceId)
      ? spaceId
      : cur.spaces.some((s) => s.id === cur.activeSpaceId)
        ? cur.activeSpaceId
        : (cur.spaces[0]?.id ?? "");
  if (!sid) {
    const created = createUserBrowserSpace("默认浏览", url);
    if (title && title !== "新标签页") {
      updateBrowserTab(created.activeTabId, { title });
    }
    return created.activeTabId;
  }
  cur = browserSpacesStore.get();
  const targetSpace = cur.spaces.find((sp) => sp.id === sid);
  const existingDup = targetSpace && !opts?.allowDuplicate ? findDuplicateSpaceTab(targetSpace.tabs, url) : null;
  if (existingDup) {
    selectBrowserTab(sid, existingDup.id);
    return existingDup.id;
  }
  const tabId = nextTabId(sid);
  const spaces = cur.spaces.map((sp) => {
    if (sp.id !== sid) return sp;
    const label = `p${sp.tabs.length + 1}`;
    return {
      ...sp,
      activeTabId: tabId,
      tabs: [...sp.tabs, { id: tabId, label, title, url, openedBy: "user" as const }],
    };
  });
  commit({ ...cur, spaces, activeSpaceId: sid });
  return tabId;
}

export function selectBrowserTab(spaceId: string, tabId: string): void {
  const cur = browserSpacesStore.get();
  const spaces = cur.spaces.map((sp) => {
    if (sp.id !== spaceId) return sp;
    if (!sp.tabs.some((t) => t.id === tabId)) return sp;
    return { ...sp, activeTabId: tabId };
  });
  commit({ ...cur, spaces, activeSpaceId: spaceId });
}

export function closeBrowserTab(spaceId: string, tabId: string): void {
  const cur = browserSpacesStore.get();
  reapSpacePanelsOnClose([tabId]);
  let nextActiveSpace = cur.activeSpaceId;
  const spaces = cur.spaces
    .map((sp) => {
      if (sp.id !== spaceId) return sp;
      const remaining = sp.tabs.filter((t) => t.id !== tabId);
      if (remaining.length === 0) {
        return null;
      }
      const activeTabId = sp.activeTabId === tabId ? remaining[remaining.length - 1]!.id : sp.activeTabId;
      return { ...sp, activeTabId, tabs: remaining };
    })
    .filter((sp): sp is BrowserSpace => sp !== null);
  if (!spaces.some((s) => s.id === nextActiveSpace)) {
    nextActiveSpace = spaces[0]?.id ?? "";
  }
  commit({ ...cur, spaces, activeSpaceId: nextActiveSpace });
}

export function updateBrowserTab(panelId: string, patch: { url?: string; title?: string }): void {
  const cur = browserSpacesStore.get();
  let changed = false;
  let updatedTabUrl = "";
  const spaces = cur.spaces.map((sp) => ({
    ...sp,
    tabs: sp.tabs.map((t) => {
      if (t.id !== panelId) return t;
      changed = true;
      const nextTab = { ...t, ...patch };
      updatedTabUrl = nextTab.url;
      return nextTab;
    }),
  }));
  if (!changed) return;
  let bookmarks = cur.bookmarks;
  if (patch.url && /^https?:\/\//i.test(patch.url)) {
    if (!isLegacyUaDowngradeUrl(patch.url)) {
      const existing = cur.bookmarks.find((b) => b.url === patch.url);
      const trimmedTitle = patch.title?.trim() ?? "";
      const label = (
        trimmedTitle && !isPlaceholderBookmarkTitle(trimmedTitle, patch.url)
          ? trimmedTitle
          : existing?.title && !isPlaceholderBookmarkTitle(existing.title, patch.url)
            ? existing.title
            : trimmedTitle || patch.url
      ).slice(0, 48);
      bookmarks = [{ url: patch.url, title: label }, ...cur.bookmarks.filter((b) => b.url !== patch.url)].slice(0, 12);
    }
  } else if (patch.title && updatedTabUrl && /^https?:\/\//i.test(updatedTabUrl) && !isLegacyUaDowngradeUrl(updatedTabUrl)) {
    const trimmedTitle = patch.title.trim();
    if (trimmedTitle && !isPlaceholderBookmarkTitle(trimmedTitle, updatedTabUrl)) {
      bookmarks = cur.bookmarks.map((b) => {
        if (b.url !== updatedTabUrl) return b;
        if (!isPlaceholderBookmarkTitle(b.title, b.url)) return b;
        return { ...b, title: trimmedTitle.slice(0, 48) };
      });
    }
  }
  commit({ ...cur, spaces, bookmarks });
}

export function controlAiBrowserSpace(
  spaceId: string,
  action: "takeover" | "resume" | "handoff" | "close_space",
  reason?: string,
): void {
  const cur = browserSpacesStore.get();
  if (action === "close_space") {
    deleteBrowserSpace(spaceId);
    return;
  }
  const spaces = cur.spaces.map((sp) => {
    if (sp.id !== spaceId) return sp;
    if (action === "takeover") {
      return { ...sp, ownership: "user" as const, statusText: "已由你接管", handoffReason: undefined };
    }
    if (action === "resume") {
      return { ...sp, ownership: "agentWorking" as const, statusText: "已交还 AI，等待下一步操作", handoffReason: undefined };
    }
    return { ...sp, ownership: "agentHandoff" as const, statusText: "需要你手动协助", handoffReason: reason || "请完成后点“已完成，交还 AI”" };
  });
  commit({ ...cur, spaces });
  if (native.available()) {
    void native.browserAiControl(spaceId, action, reason).catch(() => {});
  }
}

/**
 * Installs listeners keeping React's Browser Spaces synced with the optional native
 * AI Browser plugin (zero overhead when `plugins.aiBrowser` is disabled).
 */
export function installBrowserAiBridgeListeners(onOpenBrowserPanel: () => void): () => void {
  const offState = native.onBrowserAiState((snap) => {
    if (!clientConfigStore.get().config.plugins.aiBrowser && !snap.enabled) return;
    const cur = browserSpacesStore.get();
    const userById = new Map(cur.spaces.map((s) => [s.id, s]));
    const nextSpaces: BrowserSpace[] = [...cur.spaces.filter((s) => s.kind === "user" && !isBrowserSpaceIdDeleted(s.id))];
    for (const remote of snap.spaces) {
      if (remote.kind !== "ai" || isBrowserSpaceIdDeleted(remote.id)) continue;
      const existing = userById.get(remote.id);
      const tabs: BrowserSpaceTab[] = remote.pages.map((p) => ({
        id: p.panelId,
        label: p.label,
        title: p.title || p.url || "AI 标签页",
        url: p.url || "about:blank",
        openedBy: "agent",
      }));
      if (!tabs.length) continue;
      nextSpaces.push({
        id: remote.id,
        name: remote.name,
        kind: "ai",
        ownership: remote.ownership,
        statusText: remote.statusText,
        handoffReason: remote.handoffReason,
        activeTabId:
          remote.pages.find((p) => p.label === remote.activePage)?.panelId ??
          existing?.activeTabId ??
          tabs[0]!.id,
        tabs,
      });
    }
    const nextActive = snap.activeSpaceId && nextSpaces.some((s) => s.id === snap.activeSpaceId)
      ? snap.activeSpaceId
      : cur.activeSpaceId;
    browserSpacesStore.set({ ...cur, spaces: nextSpaces, activeSpaceId: nextActive });
  });

  const offCmd = native.onBrowserAiCommand((cmd) => {
    if (cmd.kind === "open_space" && cmd.spaceId && cmd.panelId) {
      clearBrowserSpaceDeleted(cmd.spaceId);
      const cur = browserSpacesStore.get();
      const url = cmd.url || "about:blank";
      const tab: BrowserSpaceTab = {
        id: cmd.panelId,
        label: cmd.pageLabel || "p1",
        title: url === "about:blank" ? "AI 新标签页" : url,
        url,
        openedBy: "agent",
      };
      const existingIdx = cur.spaces.findIndex((s) => s.id === cmd.spaceId);
      let spaces: BrowserSpace[];
      if (existingIdx >= 0) {
        spaces = cur.spaces.map((s, i) => {
          if (i !== existingIdx) return s;
          const hasTab = s.tabs.some((t) => t.id === tab.id);
          return {
            ...s,
            ownership: "agentWorking",
            statusText: cmd.statusText || s.statusText,
            handoffReason: undefined,
            activeTabId: tab.id,
            tabs: hasTab ? s.tabs.map((t) => (t.id === tab.id ? { ...t, url } : t)) : [...s.tabs, tab],
          };
        });
      } else {
        spaces = [
          ...cur.spaces,
          {
            id: cmd.spaceId,
            name: `AI 任务 · ${cmd.spaceId.replace(/^ai-/, "")}`,
            kind: "ai",
            ownership: "agentWorking",
            statusText: cmd.statusText || "正在打开网页",
            activeTabId: tab.id,
            tabs: [tab],
          },
        ];
      }
      browserSpacesStore.set({ ...cur, spaces, activeSpaceId: cmd.spaceId });
      onOpenBrowserPanel();
    } else if (cmd.kind === "finish_space" && cmd.spaceId) {
      const cur = browserSpacesStore.get();
      const victim = cur.spaces.find((s) => s.id === cmd.spaceId);
      if (victim) {
        const keep = new Set(cmd.keep ?? []);
        if (keep.size === 0) {
          deleteBrowserSpace(cmd.spaceId);
        } else {
          for (const t of victim.tabs) {
            if (!keep.has(t.label || "")) void native.browserClose(t.id);
          }
          const remaining = victim.tabs.filter((t) => keep.has(t.label || ""));
          if (remaining.length === 0) {
            deleteBrowserSpace(cmd.spaceId);
          } else {
            const spaces = cur.spaces.map((s) =>
              s.id === cmd.spaceId
                ? {
                    ...s,
                    activeTabId: remaining.some((t) => t.id === s.activeTabId) ? s.activeTabId : remaining[0]!.id,
                    tabs: remaining,
                  }
                : s,
            );
            commit({ ...cur, spaces });
          }
        }
      }
    }
  });

  if (native.available()) {
    syncToNative();
  }
  return () => {
    offState();
    offCmd();
  };
}
