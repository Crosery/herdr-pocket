import { useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react";
import { assistantStore } from "./assistant";
import type { AssistantAttachment } from "./assistantAttachments";
import { settingsStore, type AppSettings } from "./store";

// One tab-local slot only. Never register with workspace persistence or sync.
// The primary assistant exposes one thread per paired viewer. Direct conversations
// have a separate bot + room draft owner, and must not read or write this slot.
const DRAFT_SLOT = "herdr-pocket-main-assistant-draft-v1";
const MAX_SCOPED_DRAFT_BUNDLES = 8;

interface PersistedDraftAttachment {
  id: string;
  kind: AssistantAttachment["kind"];
  name: string;
  size?: number;
  mime?: string;
  path?: string;
  relPath?: string;
  excerpt?: string;
  truncated?: boolean;
  previewUrl?: string;
  uploadImage?: AssistantAttachment["uploadImage"];
  width?: number;
  height?: number;
  sig?: string;
}

interface ScopedDraftBundle {
  text: string;
  attachments: AssistantAttachment[];
  editSeq: number;
  retryClientMessageId: string | null;
}

const memoryDraftBundles = new Map<string, ScopedDraftBundle>();
const draftListeners = new Set<() => void>();

function notifyDraftListeners(): void {
  for (const fn of draftListeners) fn();
}

function isLocalPseudoId(id: string): boolean {
  return id.startsWith("__opt_u_") || id.startsWith("__failed_u_");
}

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

function serializeDraftAttachment(att: AssistantAttachment): PersistedDraftAttachment {
  return {
    id: att.id,
    kind: att.kind,
    name: att.name,
    ...(att.size !== undefined ? { size: att.size } : {}),
    ...(att.mime !== undefined ? { mime: att.mime } : {}),
    ...(att.path !== undefined ? { path: att.path } : {}),
    ...(att.relPath !== undefined ? { relPath: att.relPath } : {}),
    ...(att.excerpt !== undefined ? { excerpt: att.excerpt } : {}),
    ...(att.truncated !== undefined ? { truncated: att.truncated } : {}),
    ...(att.previewUrl?.startsWith("data:") ? { previewUrl: att.previewUrl } : {}),
    ...(att.uploadImage ? { uploadImage: { ...att.uploadImage } } : {}),
    ...(att.width !== undefined ? { width: att.width } : {}),
    ...(att.height !== undefined ? { height: att.height } : {}),
    ...(att.sig !== undefined ? { sig: att.sig } : {}),
  };
}

function revokeDraftBlobUrls(attachments: readonly AssistantAttachment[] | undefined): void {
  if (!attachments?.length || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const att of attachments) {
    if (att.previewUrl?.startsWith("blob:")) {
      try { URL.revokeObjectURL(att.previewUrl); } catch { /* noop */ }
    }
  }
}

function hydrateDraftAttachments(raw: unknown): AssistantAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: AssistantAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<PersistedDraftAttachment>;
    if (typeof rec.id !== "string" || typeof rec.name !== "string" || typeof rec.kind !== "string") continue;
    const uploadImage = rec.uploadImage && typeof rec.uploadImage === "object" ? { ...rec.uploadImage } : undefined;
    const previewUrl =
      typeof rec.previewUrl === "string"
        ? rec.previewUrl
        : uploadImage?.mime && uploadImage?.data
          ? `data:${uploadImage.mime};base64,${uploadImage.data}`
          : undefined;
    out.push({
      id: rec.id,
      kind: rec.kind,
      name: rec.name,
      ...(typeof rec.size === "number" ? { size: rec.size } : {}),
      ...(typeof rec.mime === "string" ? { mime: rec.mime } : {}),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.relPath === "string" ? { relPath: rec.relPath } : {}),
      ...(typeof rec.excerpt === "string" ? { excerpt: rec.excerpt } : {}),
      ...(typeof rec.truncated === "boolean" ? { truncated: rec.truncated } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ...(uploadImage ? { uploadImage } : {}),
      ...(typeof rec.width === "number" ? { width: rec.width } : {}),
      ...(typeof rec.height === "number" ? { height: rec.height } : {}),
      ...(typeof rec.sig === "string" ? { sig: rec.sig } : {}),
    });
  }
  return out;
}

function writeMemoryBundle(scope: string, bundle: ScopedDraftBundle): void {
  if (!bundle.text && bundle.attachments.length === 0 && !bundle.retryClientMessageId && bundle.editSeq === 0) {
    memoryDraftBundles.delete(scope);
    return;
  }
  memoryDraftBundles.delete(scope);
  memoryDraftBundles.set(scope, {
    text: bundle.text,
    attachments: [...bundle.attachments],
    editSeq: bundle.editSeq,
    retryClientMessageId: bundle.retryClientMessageId,
  });
  while (memoryDraftBundles.size > MAX_SCOPED_DRAFT_BUNDLES) {
    const oldest = memoryDraftBundles.keys().next().value;
    if (oldest !== undefined) memoryDraftBundles.delete(oldest);
    else break;
  }
}

function persistBundleToStorage(scope: string, bundle: ScopedDraftBundle): void {
  if (!bundle.text && bundle.attachments.length === 0) {
    try { sessionStorage.removeItem(DRAFT_SLOT); } catch { /* noop */ }
    return;
  }
  try {
    const serialized = bundle.attachments.map(serializeDraftAttachment);
    sessionStorage.setItem(
      DRAFT_SLOT,
      JSON.stringify({
        scope,
        text: bundle.text,
        attachments: serialized,
        ...(bundle.retryClientMessageId ? { retryClientMessageId: bundle.retryClientMessageId } : {}),
      }),
    );
  } catch {
    try {
      if (bundle.text) sessionStorage.setItem(DRAFT_SLOT, JSON.stringify({ scope, text: bundle.text }));
      else sessionStorage.removeItem(DRAFT_SLOT);
    } catch {
      try { sessionStorage.removeItem(DRAFT_SLOT); } catch { /* noop */ }
    }
  }
}

function discardDraft(scopeToClear?: string | null): void {
  if (scopeToClear) {
    revokeDraftBlobUrls(memoryDraftBundles.get(scopeToClear)?.attachments);
    memoryDraftBundles.delete(scopeToClear);
  } else {
    for (const bundle of memoryDraftBundles.values()) revokeDraftBlobUrls(bundle.attachments);
    memoryDraftBundles.clear();
  }
  try { sessionStorage.removeItem(DRAFT_SLOT); } catch { /* noop */ }
  notifyDraftListeners();
}

function readBundle(scope: string | null): ScopedDraftBundle {
  if (!scope) return { text: "", attachments: [], editSeq: 0, retryClientMessageId: null };
  const mem = memoryDraftBundles.get(scope);
  if (mem) {
    return {
      text: mem.text,
      attachments: [...mem.attachments],
      editSeq: mem.editSeq,
      retryClientMessageId: mem.retryClientMessageId,
    };
  }
  try {
    const raw = sessionStorage.getItem(DRAFT_SLOT);
    if (raw) {
      const record = JSON.parse(raw);
      if (record?.scope === scope) {
        const hydrated: ScopedDraftBundle = {
          text: typeof record.text === "string" ? record.text : "",
          attachments: hydrateDraftAttachments(record.attachments),
          editSeq: 0,
          retryClientMessageId: typeof record.retryClientMessageId === "string" ? record.retryClientMessageId : null,
        };
        if (hydrated.text || hydrated.attachments.length > 0 || hydrated.retryClientMessageId) {
          writeMemoryBundle(scope, hydrated);
        }
        return hydrated;
      }
    }
  } catch {
    // Ignore unavailable storage and malformed records.
  }
  return { text: "", attachments: [], editSeq: 0, retryClientMessageId: null };
}

function commitBundle(scope: string, next: ScopedDraftBundle): void {
  writeMemoryBundle(scope, next);
  persistBundleToStorage(scope, next);
  notifyDraftListeners();
}

function clearDeliveredRetryDraftsFromItems(): void {
  const scope = scopeOf(settingsStore.get());
  if (!scope) return;
  const cur = readBundle(scope);
  if (!cur.retryClientMessageId) return;
  const delivered = assistantStore
    .get()
    .items.some((it) => it.role === "user" && !isLocalPseudoId(it.id) && it.clientMessageId === cur.retryClientMessageId);
  if (!delivered) return;
  revokeDraftBlobUrls(cur.attachments);
  commitBundle(scope, { text: "", attachments: [], editSeq: cur.editSeq + 1, retryClientMessageId: null });
}

// Keep the invalidation & delivery-reconciliation fence alive even while AssistantView is unmounted.
let observing = false;
function observeSession(): void {
  if (observing) return;
  observing = true;
  let owner = scopeOf(settingsStore.get());
  let epoch = assistantStore.get().resetSeq;
  settingsStore.subscribe(() => {
    const next = scopeOf(settingsStore.get());
    if (next === owner) return;
    if (owner) discardDraft(owner);
    owner = next;
  });
  assistantStore.subscribe(() => {
    const next = assistantStore.get().resetSeq;
    if (epoch !== next) {
      epoch = next;
      discardDraft();
      return;
    }
    clearDeliveredRetryDraftsFromItems();
  });
}

function sameAttachmentList(a: readonly AssistantAttachment[], b: readonly AssistantAttachment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!, y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.uploadImage?.data !== y.uploadImage?.data) return false;
  }
  return true;
}

/** Reads staged attachments persisted for the active main-assistant scope. */
export function readMainDraftAttachments(): AssistantAttachment[] {
  observeSession();
  return readBundle(scopeOf(settingsStore.get())).attachments;
}

/** Atomically persists staged attachments for the active main-assistant scope alongside the text draft. */
export function writeMainDraftAttachments(epoch: number, attachments: readonly AssistantAttachment[]): void {
  observeSession();
  if (epoch !== assistantStore.get().resetSeq) return;
  const scope = scopeOf(settingsStore.get());
  if (!scope) return;
  const cur = readBundle(scope);
  if (sameAttachmentList(cur.attachments, attachments)) return;
  commitBundle(scope, { text: cur.text, attachments: [...attachments], editSeq: cur.editSeq + 1, retryClientMessageId: null });
}

/** Atomically clears the active main draft at send start and returns a scope/generation token independent of component mount state. */
export function beginMainDraftSend(epoch: number): { scope: string | null; clearedEditSeq: number } {
  observeSession();
  const scope = scopeOf(settingsStore.get());
  if (!scope || epoch !== assistantStore.get().resetSeq) return { scope: null, clearedEditSeq: 0 };
  const cur = readBundle(scope);
  const clearedEditSeq = cur.editSeq + 1;
  commitBundle(scope, { text: "", attachments: [], editSeq: clearedEditSeq, retryClientMessageId: null });
  return { scope, clearedEditSeq };
}

/**
 * Scope-owned failure recovery independent of component mount state:
 * - If the same `(scope, epoch)` draft is still untouched at `clearedEditSeq`, atomically restores
 *   full `(text, attachments, retryClientMessageId)` even when AssistantView is parked, unmounted, or remounted.
 * - If the user already edited the composer (including in a remounted instance), returns `"retain"` so
 *   the failed message stays independently recoverable in the thread without overwriting new edits.
 */
export function restoreMainDraftOnFailure(params: {
  scope: string | null;
  epoch: number;
  clearedEditSeq: number;
  text: string;
  attachments: readonly AssistantAttachment[];
  clientMessageId: string;
}): "restored" | "retain" {
  observeSession();
  const { scope, epoch, clearedEditSeq, text, attachments, clientMessageId } = params;
  if (!scope || epoch !== assistantStore.get().resetSeq || scopeOf(settingsStore.get()) !== scope) {
    return "restored";
  }
  const cur = readBundle(scope);
  if (cur.editSeq === clearedEditSeq && !cur.text.trim() && cur.attachments.length === 0) {
    commitBundle(scope, {
      text,
      attachments: [...attachments],
      editSeq: cur.editSeq + 1,
      retryClientMessageId: clientMessageId,
    });
    return "restored";
  }
  return "retain";
}

export function useMainDraftBoundary(): string {
  const scope = settingsStore.use(scopeOf);
  const epoch = assistantStore.use(s => s.resetSeq);
  useLayoutEffect(observeSession, []);
  return JSON.stringify([scope, epoch]);
}

/** Prefills the primary assistant composer draft cleanly without sending automatically. */
export function prefillMainAssistantDraft(nextText: string): boolean {
  observeSession();
  const scope = scopeOf(settingsStore.get());
  if (!scope) return false;
  const cur = readBundle(scope);
  commitBundle(scope, {
    text: nextText,
    attachments: cur.attachments,
    editSeq: cur.editSeq + 1,
    retryClientMessageId: null,
  });
  return true;
}

export function useAssistantDraft(direct: { initialDraft: string } | undefined, epoch: number): [string, Dispatch<SetStateAction<string>>] {
  observeSession();
  const [scope] = useState(() => direct ? null : scopeOf(settingsStore.get()));
  const [text, setTextState] = useState(() => direct?.initialDraft ?? readBundle(scope).text);

  useLayoutEffect(() => {
    if (direct || !scope) return;
    let lastSynced = readBundle(scope).text;
    if (lastSynced !== text) setTextState(lastSynced);
    const sync = () => {
      if (epoch !== assistantStore.get().resetSeq || scope !== scopeOf(settingsStore.get())) return;
      const latest = readBundle(scope).text;
      if (latest === lastSynced) return;
      lastSynced = latest;
      setTextState(latest);
    };
    draftListeners.add(sync);
    return () => { draftListeners.delete(sync); };
  }, [direct, epoch, scope]);

  const setDraft: Dispatch<SetStateAction<string>> = (action) => {
    const cur = !direct && scope ? readBundle(scope) : null;
    const baseText = cur ? cur.text : text;
    const nextText = typeof action === "function" ? action(baseText) : action;
    if (!direct && scope && epoch === assistantStore.get().resetSeq && scope === scopeOf(settingsStore.get())) {
      const live = cur ?? readBundle(scope);
      if (live.text !== nextText) {
        commitBundle(scope, { text: nextText, attachments: live.attachments, editSeq: live.editSeq + 1, retryClientMessageId: null });
      }
    }
    setTextState(nextText);
  };

  return [text, setDraft];
}

/** Keeps main-assistant staged attachments bidirectionally synchronized across unmount/remount, failure rollback, and GET reconciliation. */
export function useSyncMainDraftAttachments(
  direct: { initialDraft: string } | undefined,
  epoch: number,
  attachments: readonly AssistantAttachment[],
  setAttachments?: Dispatch<SetStateAction<AssistantAttachment[]>>,
): void {
  observeSession();
  const [scope] = useState(() => direct ? null : scopeOf(settingsStore.get()));

  useLayoutEffect(() => {
    if (direct || !scope || !setAttachments) return;
    let lastSynced = readBundle(scope).attachments;
    const sync = () => {
      if (epoch !== assistantStore.get().resetSeq || scope !== scopeOf(settingsStore.get())) return;
      const latest = readBundle(scope).attachments;
      if (sameAttachmentList(lastSynced, latest)) return;
      lastSynced = latest;
      setAttachments(latest);
    };
    draftListeners.add(sync);
    return () => { draftListeners.delete(sync); };
  }, [direct, epoch, scope, setAttachments]);

  useLayoutEffect(() => {
    if (direct || epoch !== assistantStore.get().resetSeq || scope !== scopeOf(settingsStore.get())) return;
    if (!scope) return;
    const cur = readBundle(scope);
    if (sameAttachmentList(cur.attachments, attachments)) return;
    commitBundle(scope, { text: cur.text, attachments: [...attachments], editSeq: cur.editSeq + 1, retryClientMessageId: null });
  }, [direct, epoch, scope, attachments]);
}
