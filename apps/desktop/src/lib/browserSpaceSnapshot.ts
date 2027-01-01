import type { BrowserSpace, BrowserSpacesState, BrowserSpaceTab } from "./browserSpaceModel";
import { hydrateRecent, retainExpandedSpaces, mergeSharedTimeline } from "./browserSpaceArchive";
import { isLegacyUaDowngradeUrl, recoverLegacyUaDowngradeUrl } from "./browserUx";
import { isBrowserSpaceIdDeleted } from "./deletionTombstones";
import { omitPreviewLocation } from "./htmlPreview";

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

function decode(raw: string | null): BrowserSpacesState | undefined {
  try {
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<BrowserSpacesState> | null;
    if (!parsed || typeof parsed !== "object") return;
    const hasSavedSpaces = Array.isArray(parsed.spaces);
    if (!hasSavedSpaces) return;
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
    const recent = hydrateRecent(parsed.recent, spaces, sanitizeSavedTab, isBrowserSpaceIdDeleted);
    return retainExpandedSpaces({ spaces, activeSpaceId, bookmarks, recent });
  } catch {
    return;
  }
}

/** Each window tracks the last lightweight snapshot it actually observed.
 * Storage notifications alone arrive too late if an unrelated local write
 * happens in the same turn as a close/restore in another window. */
export function browserSpaceSnapshot(key: string) {
  let last: BrowserSpacesState | undefined;
  let encoded: string | null = null;
  let protectedHere: ((space: BrowserSpace) => boolean) | undefined;
  const read = () => {
    try { return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null; }
    catch { return null; }
  };

  function load() {
    const raw = read();
    last = decode(raw);
    encoded = raw?.includes("previewDataUrl") ? null : raw;
    return last;
  }

  function merge(local: BrowserSpacesState) {
    if (!protectedHere) return local;
    const raw = read();
    if (raw === encoded) return local;
    const next = decode(raw);
    if (!next) return local;
    const merged = mergeSharedTimeline(local, last, next, protectedHere);
    last = next;
    encoded = raw?.includes("previewDataUrl") ? null : raw;
    return merged;
  }

  function write(current: BrowserSpacesState) {
    const next = merge(current);
    const spaces = next.spaces.filter(sp => sp.kind === "user").map(({ previewDataUrl: _drop, ...rest }) => rest);
    const activeSpaceId = spaces.some(sp => sp.id === next.activeSpaceId) ? next.activeSpaceId : (spaces[0]?.id ?? "");
    const saved = { spaces, activeSpaceId, bookmarks: next.bookmarks, recent: next.recent };
    try {
      const serialized = JSON.stringify(saved, omitPreviewLocation);
      localStorage.setItem(key, serialized);
      last = saved;
      encoded = serialized;
    } catch { /* Storage unavailable: keep this session's tabs. */ }
    return next;
  }

  function watch(isOpen: (space: BrowserSpace) => boolean, onChange: () => void) {
    if (typeof window === "undefined") return () => {};
    protectedHere = isOpen;
    const changed = (event: StorageEvent) => {
      if (event.key === key && event.newValue !== null) onChange();
    };
    window.addEventListener("storage", changed);
    onChange();
    return () => {
      window.removeEventListener("storage", changed);
      protectedHere = undefined;
    };
  }

  return { load, write, watch, merge };
}
