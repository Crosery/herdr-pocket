import AsyncStorage from "@react-native-async-storage/async-storage";
import type { Attachment } from "./attach";
import { registerMobileDeliverySignOutCleanup } from "./mobileDeliveryGuard";

const DRAFT_KEY = "herdr-pocket-mobile-drafts-v1";
const DRAFT_ATTACHMENTS_KEY = "herdr-pocket-mobile-draft-attachments-v1";
const MAX_PERSISTED_DRAFT_ATTACHMENTS_CHARS = 512_000;
/** Coalesces rapid typing so AsyncStorage never serializes the full draft table on every keystroke. */
export const DRAFT_FLUSH_DEBOUNCE_MS = 350;
const textMap = new Map<string, string>();
const picturesMap = new Map<string, Attachment[]>();
let lastPersistedAttJson = "{}";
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
  const attEntries = [...picturesMap.entries()].filter(([, list]) => list.length > 0).slice(-50);
  let attJson = JSON.stringify(Object.fromEntries(attEntries));
  if (attJson.length > MAX_PERSISTED_DRAFT_ATTACHMENTS_CHARS) {
    const slim = attEntries.map(([k, list]) => [k, list.map((a) => (a.data && a.data.length > 64_000 ? { ...a, data: "" } : a))]);
    attJson = JSON.stringify(Object.fromEntries(slim));
  }
  const writes: Promise<unknown>[] = [
    AsyncStorage.setItem(DRAFT_KEY, JSON.stringify(obj)).catch(() => {}),
  ];
  if (attJson !== lastPersistedAttJson) {
    lastPersistedAttJson = attJson;
    writes.push(AsyncStorage.setItem(DRAFT_ATTACHMENTS_KEY, attJson).catch(() => {}));
  }
  return Promise.all(writes).then(() => {});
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
  hydratePromise = Promise.all([
    AsyncStorage.getItem(DRAFT_KEY).catch(() => null),
    AsyncStorage.getItem(DRAFT_ATTACHMENTS_KEY).catch(() => null),
  ])
    .then(([raw, rawAtts]) => {
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const merged = new Map<string, string>();
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string" && v.length > 0 && !touchedBeforeHydrate.has(k) && !textMap.has(k)) {
              merged.set(k, v);
            }
          }
          for (const [k, v] of textMap) merged.set(k, v);
          textMap.clear();
          for (const [k, v] of merged) textMap.set(k, v);
        }
      }
      if (rawAtts) {
        const parsedAtts = JSON.parse(rawAtts) as Record<string, unknown>;
        if (parsedAtts && typeof parsedAtts === "object" && !Array.isArray(parsedAtts)) {
          for (const [k, v] of Object.entries(parsedAtts)) {
            if (!Array.isArray(v) || touchedBeforeHydrate.has(k) || picturesMap.has(k)) continue;
            const list = v.filter((a): a is Attachment => Boolean(a && typeof a === "object" && typeof (a as Attachment).id === "string"));
            if (list.length) picturesMap.set(k, list);
          }
        }
      }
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
  if (!hydrated) touchedBeforeHydrate.add(agentKey);
  if (!pictures.length) picturesMap.delete(agentKey);
  else picturesMap.set(agentKey, [...pictures]);
  scheduleFlushTextStorage();
}

export function clearMobileDraft(agentKey: string): void {
  if (!agentKey) return;
  if (!hydrated) touchedBeforeHydrate.add(agentKey);
  textMap.delete(agentKey);
  picturesMap.delete(agentKey);
  void flushMobileDraftsNow();
}

export function clearAllMobileDrafts(): void {
  if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
  textMap.clear();
  picturesMap.clear();
  lastPersistedAttJson = "{}";
  touchedBeforeHydrate.clear();
  dirtyBeforeHydrate = false;
  void AsyncStorage.removeItem(DRAFT_KEY).catch(() => {});
  void AsyncStorage.removeItem(DRAFT_ATTACHMENTS_KEY).catch(() => {});
}

registerMobileDeliverySignOutCleanup(clearAllMobileDrafts);
