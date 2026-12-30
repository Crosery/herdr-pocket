import { useLayoutEffect, useState } from "react";
import { assistantStore } from "./assistant";
import { settingsStore, type AppSettings } from "./store";

// One tab-local slot only. Never register with workspace persistence or sync.
// The primary assistant exposes one thread per paired viewer. Direct conversations
// have a separate bot + room draft owner, and must not read or write this slot.
const DRAFT_SLOT = "herdr-pocket-main-assistant-draft-v1";

function scopeOf({ server, deviceId }: AppSettings): string | null {
  if (!server || !deviceId?.trim()) return null;
  try {
    const url = new URL(server);
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    return JSON.stringify([url.href.replace(/\/+$/, ""), deviceId, "main", "default"]);
  } catch {
    return null;
  }
}

function discardDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_SLOT);
  } catch {
    // Private browsing or blocked storage must not disable the live editor.
  }
}

function readDraft(scope: string | null): string {
  if (!scope) return "";
  try {
    const raw = sessionStorage.getItem(DRAFT_SLOT);
    if (raw) {
      const record = JSON.parse(raw);
      if (record?.scope === scope && typeof record.text === "string") return record.text;
    }
  } catch {
    // Ignore unavailable storage and malformed records.
  }
  return "";
}

// Keep the invalidation fence alive even when signing out from a different view.
// Do not confuse initial server hydration with clearing a live conversation.
let observing = false;
function observeSession(): void {
  if (observing) return;
  observing = true;
  let owner = scopeOf(settingsStore.get());
  let epoch = assistantStore.get().resetSeq;
  settingsStore.subscribe(() => {
    const next = scopeOf(settingsStore.get());
    if (next === owner) return;
    if (owner) discardDraft();
    owner = next;
  });
  assistantStore.subscribe(() => {
    const next = assistantStore.get().resetSeq;
    if (epoch === next) return;
    epoch = next;
    discardDraft();
  });
}

export function useMainDraftBoundary(): string {
  const scope = settingsStore.use(scopeOf);
  const epoch = assistantStore.use(s => s.resetSeq);
  useLayoutEffect(observeSession, []);
  // Reset the native textarea, IME and attachment refs together, before painting
  // a new owner. Busy, Stop and normal history updates never change the key.
  return JSON.stringify([scope, epoch]);
}

export function useAssistantDraft(direct: { initialDraft: string } | undefined, epoch: number) {
  const [scope] = useState(() => direct ? null : scopeOf(settingsStore.get()));
  const draft = useState(() => direct?.initialDraft ?? readDraft(scope));
  const [text] = draft;
  useLayoutEffect(() => {
    if (direct || epoch !== assistantStore.get().resetSeq || scope !== scopeOf(settingsStore.get())) return;
    if (!scope || !text) {
      discardDraft();
      return;
    }
    try {
      sessionStorage.setItem(DRAFT_SLOT, JSON.stringify({scope, text}));
    } catch {
      // A failed write must not resurrect the previous, now stale draft.
      discardDraft();
    }
  }, [direct, epoch, scope, text]);
  return draft;
}
