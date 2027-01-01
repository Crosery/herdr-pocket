import {
  BROWSER_HISTORY_LIMIT,
  clearHistoryRange,
  createBrowserHistoryState,
  recordHistoryVisit,
  removeHistoryEntry,
  undoRemoveHistoryEntry,
  type BrowserHistoryClearRange,
  type BrowserHistoryEntry,
  type BrowserHistoryState,
} from "./browserUx";
import { createStore } from "./store";

const HISTORY_STORAGE_KEY = "herdr-pocket:browser-history:v1";

function loadPersistedHistory(): BrowserHistoryEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BrowserHistoryEntry =>
        typeof item === "object" &&
        item !== null &&
        typeof item.url === "string" &&
        typeof item.title === "string" &&
        typeof item.visitedAt === "number" &&
        typeof item.visitCount === "number",
    );
  } catch {
    return [];
  }
}

function persistHistory(entries: readonly BrowserHistoryEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(entries.slice(0, BROWSER_HISTORY_LIMIT)));
  } catch {
    // ignore storage quota errors
  }
}

export const sharedBrowserHistoryStore = createStore<BrowserHistoryState>(
  createBrowserHistoryState(loadPersistedHistory()),
);

export function recordSharedBrowserHistory(visit: {
  url: string;
  title?: string;
  visitedAt?: number;
  faviconUrl?: string | null;
}): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = recordHistoryVisit(prev, {
      url: visit.url,
      title: visit.title,
      visitedAt: visit.visitedAt ?? Date.now(),
      faviconUrl: visit.faviconUrl,
    });
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function removeSharedBrowserHistory(url: string): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = removeHistoryEntry(prev, url);
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function undoRemoveSharedBrowserHistory(): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = undoRemoveHistoryEntry(prev);
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function clearSharedBrowserHistory(range: BrowserHistoryClearRange): void {
  const now = Date.now();
  const tzOffsetMinutes = -new Date(now).getTimezoneOffset();
  sharedBrowserHistoryStore.set((prev) => {
    const next = clearHistoryRange(prev, range, now, tzOffsetMinutes);
    persistHistory(next.entries);
    return next;
  });
}
