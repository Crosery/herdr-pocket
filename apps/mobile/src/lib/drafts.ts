import AsyncStorage from "@react-native-async-storage/async-storage";
import type { Attachment } from "./attach";

const DRAFT_KEY = "herdr-pocket-mobile-drafts-v1";
/** Coalesces rapid typing so AsyncStorage never serializes the full draft table on every keystroke. */
export const DRAFT_FLUSH_DEBOUNCE_MS = 350;
const textMap = new Map<string, string>();
const picturesMap = new Map<string, Attachment[]>();
const touchedBeforeHydrate = new Set<string>();
let dirtyBeforeHydrate = false;
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function flushTextStorageNow(): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!hydrated) {
    dirtyBeforeHydrate = true;
    void hydrateMobileDrafts();
    return Promise.resolve();
  }
  const entries = [...textMap.entries()].filter(([, v]) => v.length > 0).slice(-200);
  const obj = Object.fromEntries(entries);
  return AsyncStorage.setItem(DRAFT_KEY, JSON.stringify(obj)).catch(() => {});
}

function scheduleFlushTextStorage(): void {
  if (!hydrated) {
    dirtyBeforeHydrate = true;
    void hydrateMobileDrafts();
    return;
  }
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushTextStorageNow();
  }, DRAFT_FLUSH_DEBOUNCE_MS);
  if (typeof flushTimer === "object" && flushTimer !== null && "unref" in flushTimer) {
    (flushTimer as { unref: () => void }).unref();
  }
}

/** Immediately flushes any pending debounced draft write (call on send, clear, or app background). */
export function flushMobileDraftsNow(): Promise<void> {
  return flushTextStorageNow();
}

export function hydrateMobileDrafts(): Promise<void> {
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  hydratePromise = AsyncStorage.getItem(DRAFT_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const merged = new Map<string, string>();
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.length > 0 && !touchedBeforeHydrate.has(k) && !textMap.has(k)) {
          merged.set(k, v);
        }
      }
      for (const [k, v] of textMap) merged.set(k, v);
      textMap.clear();
      for (const [k, v] of merged) textMap.set(k, v);
    })
    .catch(() => {})
    .then(async () => {
      hydrated = true;
      touchedBeforeHydrate.clear();
      const needsFlush = dirtyBeforeHydrate;
      dirtyBeforeHydrate = false;
      if (needsFlush) {
        await flushTextStorageNow();
      }
      for (const fn of listeners) fn();
    });
  return hydratePromise;
}

export function onDraftsHydrated(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getMobileDraft(agentKey: string): { text: string; pictures: Attachment[] } {
  return {
    text: textMap.get(agentKey) ?? "",
    pictures: picturesMap.get(agentKey) ?? [],
  };
}

export function setMobileDraftText(agentKey: string, text: string): void {
  if (!agentKey) return;
  if (!hydrated) touchedBeforeHydrate.add(agentKey);
  if (!text) textMap.delete(agentKey);
  else textMap.set(agentKey, text);
  scheduleFlushTextStorage();
}

export function setMobileDraftPictures(agentKey: string, pictures: Attachment[]): void {
  if (!agentKey) return;
  if (!pictures.length) picturesMap.delete(agentKey);
  else picturesMap.set(agentKey, [...pictures]);
}

export function clearMobileDraft(agentKey: string): void {
  if (!agentKey) return;
  if (!hydrated) touchedBeforeHydrate.add(agentKey);
  textMap.delete(agentKey);
  picturesMap.delete(agentKey);
  void flushMobileDraftsNow();
}
