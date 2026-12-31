/**
 * Bounded per-agent composer prompt history (Up/Down cycling) & pure bare-Escape
 * interrupt guard for desktop ChatUI. Zero scattered magic numbers; safe in Node/SSR.
 */

export const COMPOSER_HISTORY_STORAGE_KEY = "herdr-pocket-composer-history-v1";
export const MAX_HISTORY_PER_AGENT = 100;
export const MAX_HISTORY_AGENTS = 128;
export const MAX_HISTORY_ENTRY_CHARS = 16_000;

const IME_PROCESS_KEY_CODE = 229;
/** Debounce localStorage history writes so pressing Enter never blocks a frame on multi-MB JSON serialization. */
export const COMPOSER_HISTORY_PERSIST_DEBOUNCE_MS = 180;

export interface ComposerHistoryRecord {
  text: string;
  at: number;
}

export interface ComposerHistoryState {
  /** Index from newest (`0` = most recent sent prompt), or `-1` when not browsing history. */
  cursor: number;
  /** Unsent user draft captured when entering history browsing via `ArrowUp`. */
  draft: string;
}

export const INITIAL_COMPOSER_HISTORY_STATE: ComposerHistoryState = {
  cursor: -1,
  draft: "",
};

export type ComposerHistoryDirection = "up" | "down";

export interface ComposerHistoryStepResult {
  handled: boolean;
  nextState: ComposerHistoryState;
  /** Full composer text to apply (including any leading `/command` token). */
  nextText: string;
  /** True when stepping `ArrowDown` past index `0` exited browsing and restored `draft`. */
  restoredDraft: boolean;
}

export interface PromptHistoryRowLike {
  kind: string;
  text?: string;
  ts?: number;
}

export interface PromptHistoryOutgoingLike {
  text: string;
  ts?: number;
}

export interface PromptHistoryQueuedLike {
  text: string;
  createdAt?: number;
}

interface PersistedHistoryPayload {
  order: string[];
  byAgent: Record<string, Array<string | ComposerHistoryRecord>>;
}

let hydrated = false;
const historyByAgent = new Map<string, ComposerHistoryRecord[]>();
let historyPersistTimer: ReturnType<typeof setTimeout> | null = null;
let historyPersistDirty = false;
let historyFlushListenersInstalled = false;

function getStorageSafe(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function normalizeEntryText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.length > MAX_HISTORY_ENTRY_CHARS ? trimmed.slice(0, MAX_HISTORY_ENTRY_CHARS) : trimmed;
}

function hydrateIfNeeded(): void {
  if (hydrated) return;
  hydrated = true;
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const raw = storage.getItem(COMPOSER_HISTORY_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedHistoryPayload> | null;
    if (!parsed || typeof parsed !== "object" || !parsed.byAgent || typeof parsed.byAgent !== "object") return;
    const keys = Array.isArray(parsed.order)
      ? parsed.order.filter((k): k is string => typeof k === "string" && k.length > 0)
      : Object.keys(parsed.byAgent);
    const tailKeys = keys.slice(-MAX_HISTORY_AGENTS);
    for (const agentKey of tailKeys) {
      const list = parsed.byAgent[agentKey];
      if (!Array.isArray(list)) continue;
      const clean: ComposerHistoryRecord[] = [];
      for (const item of list) {
        if (typeof item === "string") {
          const text = normalizeEntryText(item);
          if (text) clean.push({ text, at: 0 });
        } else if (item && typeof item === "object" && typeof item.text === "string") {
          const text = normalizeEntryText(item.text);
          const at = typeof item.at === "number" && Number.isFinite(item.at) && item.at > 0 ? item.at : 0;
          if (text) clean.push({ text, at });
        }
      }
      if (clean.length > 0) {
        historyByAgent.set(agentKey, clean.slice(-MAX_HISTORY_PER_AGENT));
      }
    }
  } catch {
    // Ignore malformed persisted storage gracefully.
  }
}

function persistHistoryNow(): void {
  if (historyPersistTimer !== null) {
    clearTimeout(historyPersistTimer);
    historyPersistTimer = null;
  }
  historyPersistDirty = false;
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const order = [...historyByAgent.keys()];
    const byAgent: Record<string, ComposerHistoryRecord[]> = {};
    for (const [k, v] of historyByAgent.entries()) {
      byAgent[k] = v;
    }
    const payload: PersistedHistoryPayload = { order, byAgent };
    storage.setItem(COMPOSER_HISTORY_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or private-browsing storage errors.
  }
}

function installHistoryFlushListeners(): void {
  if (historyFlushListenersInstalled || typeof window === "undefined") return;
  historyFlushListenersInstalled = true;
  const flush = () => {
    if (historyPersistDirty) persistHistoryNow();
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }
}

function schedulePersistHistory(): void {
  historyPersistDirty = true;
  installHistoryFlushListeners();
  if (historyPersistTimer !== null) clearTimeout(historyPersistTimer);
  historyPersistTimer = setTimeout(() => {
    historyPersistTimer = null;
    if (historyPersistDirty) persistHistoryNow();
  }, COMPOSER_HISTORY_PERSIST_DEBOUNCE_MS);
  if (typeof (historyPersistTimer as { unref?: () => void }).unref === "function") {
    (historyPersistTimer as { unref: () => void }).unref();
  }
}

/** Synchronously flushes any debounced composer history write to `localStorage`. */
export function flushComposerHistoryPersist(): void {
  if (historyPersistDirty) persistHistoryNow();
}

/**
 * Records a user-submitted prompt or slash command into bounded per-agent history.
 * Moves duplicate entries to newest so pressing `ArrowUp` never repeats identical prompts.
 */
export function recordComposerHistory(agentKey: string, text: string, nowMs = Date.now()): void {
  if (!agentKey) return;
  const clean = normalizeEntryText(text);
  if (!clean) return;
  hydrateIfNeeded();

  const existing = historyByAgent.get(agentKey) ?? [];
  const deduped = existing.filter((item) => item.text !== clean);
  const at = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  deduped.push({ text: clean, at });
  const bounded = deduped.length > MAX_HISTORY_PER_AGENT ? deduped.slice(-MAX_HISTORY_PER_AGENT) : deduped;

  // Refresh LRU recency for this agentKey
  historyByAgent.delete(agentKey);
  historyByAgent.set(agentKey, bounded);

  while (historyByAgent.size > MAX_HISTORY_AGENTS) {
    const oldestKey = historyByAgent.keys().next().value;
    if (oldestKey === undefined) break;
    historyByAgent.delete(oldestKey);
  }
  schedulePersistHistory();
}

/** Returns persisted prompt records for `agentKey` in chronological (oldest -> newest) order. */
export function readComposerHistoryRecords(agentKey: string): ComposerHistoryRecord[] {
  if (!agentKey) return [];
  hydrateIfNeeded();
  return [...(historyByAgent.get(agentKey) ?? [])];
}

/** Returns persisted prompt strings for `agentKey` in chronological (oldest -> newest) order. */
export function readComposerHistory(agentKey: string): string[] {
  return readComposerHistoryRecords(agentKey).map((r) => r.text);
}

/** Resets in-memory history cache (and optionally storage) for isolated deterministic tests. */
export function resetComposerHistoryForTest(clearStorage = true): void {
  if (!clearStorage && historyPersistDirty) {
    // Simulate clean app unload/reload before clearing in-memory cache.
    persistHistoryNow();
  } else if (historyPersistTimer !== null) {
    clearTimeout(historyPersistTimer);
    historyPersistTimer = null;
    historyPersistDirty = false;
  }
  historyByAgent.clear();
  hydrated = false;
  if (clearStorage) {
    const storage = getStorageSafe();
    try {
      storage?.removeItem(COMPOSER_HISTORY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * Merges transcript user rows, persisted per-agent local history (including slash commands),
 * in-flight outgoing sends, and queued prompts into a single deduplicated, **newest-first**
 * history array bounded to `MAX_HISTORY_PER_AGENT`.
 */
export function buildMergedPromptHistory(
  agentKey: string,
  foldedRows: readonly PromptHistoryRowLike[] = [],
  outgoing: readonly PromptHistoryOutgoingLike[] = [],
  queued: readonly PromptHistoryQueuedLike[] = [],
): string[] {
  interface Candidate {
    text: string;
    ts: number;
    seq: number;
  }

  const candidates: Candidate[] = [];
  let seq = 0;

  for (const row of foldedRows) {
    if (row.kind !== "user" || typeof row.text !== "string") continue;
    const text = normalizeEntryText(row.text);
    if (!text) continue;
    const ts = typeof row.ts === "number" && Number.isFinite(row.ts) && row.ts > 0 ? row.ts : 0;
    candidates.push({ text, ts, seq: seq++ });
  }

  for (const rec of readComposerHistoryRecords(agentKey)) {
    const text = normalizeEntryText(rec.text);
    if (!text) continue;
    candidates.push({ text, ts: rec.at, seq: seq++ });
  }

  for (const item of outgoing) {
    const text = normalizeEntryText(item.text);
    if (!text) continue;
    const ts = typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts > 0 ? item.ts : 0;
    candidates.push({ text, ts, seq: seq++ });
  }

  for (const item of queued) {
    const text = normalizeEntryText(item.text);
    if (!text) continue;
    const ts =
      typeof item.createdAt === "number" && Number.isFinite(item.createdAt) && item.createdAt > 0
        ? item.createdAt
        : 0;
    candidates.push({ text, ts, seq: seq++ });
  }

  if (candidates.length === 0) return [];

  const allHaveTimestamps = candidates.every((c) => c.ts > 0);
  const chronological = allHaveTimestamps
    ? [...candidates].sort((a, b) => a.ts - b.ts || a.seq - b.seq)
    : candidates;

  // Walk newest -> oldest so the most recent occurrence wins deduplication.
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let i = chronological.length - 1; i >= 0; i -= 1) {
    const text = chronological[i]!.text;
    if (seen.has(text)) continue;
    seen.add(text);
    newestFirst.push(text);
    if (newestFirst.length >= MAX_HISTORY_PER_AGENT) break;
  }

  return newestFirst;
}

/**
 * Pure state transition for stepping through newest-first `history` on `ArrowUp` / `ArrowDown`.
 * Preserves unsent `draft` when entering browsing and restores it when pressing `ArrowDown` past index `0`.
 */
export function stepComposerHistory(
  state: ComposerHistoryState,
  direction: ComposerHistoryDirection,
  history: readonly string[],
  currentFullText: string,
): ComposerHistoryStepResult {
  if (direction === "up") {
    if (history.length === 0) {
      return { handled: false, nextState: state, nextText: currentFullText, restoredDraft: false };
    }
    if (state.cursor < 0) {
      const nextText = history[0]!;
      return {
        handled: true,
        nextState: { cursor: 0, draft: currentFullText },
        nextText,
        restoredDraft: false,
      };
    }
    const nextCursor = Math.min(state.cursor + 1, history.length - 1);
    return {
      handled: true,
      nextState: { cursor: nextCursor, draft: state.draft },
      nextText: history[nextCursor]!,
      restoredDraft: false,
    };
  }

  // direction === "down"
  if (state.cursor < 0) {
    return { handled: false, nextState: state, nextText: currentFullText, restoredDraft: false };
  }
  if (state.cursor === 0) {
    return {
      handled: true,
      nextState: INITIAL_COMPOSER_HISTORY_STATE,
      nextText: state.draft,
      restoredDraft: true,
    };
  }
  const nextCursor = Math.min(state.cursor - 1, Math.max(0, history.length - 1));
  if (history.length === 0) {
    return {
      handled: true,
      nextState: INITIAL_COMPOSER_HISTORY_STATE,
      nextText: state.draft,
      restoredDraft: true,
    };
  }
  return {
    handled: true,
    nextState: { cursor: nextCursor, draft: state.draft },
    nextText: history[nextCursor]!,
    restoredDraft: false,
  };
}

/**
 * Returns true when `ArrowUp` / `ArrowDown` at the current textarea selection should cycle prompt history
 * rather than moving the caret vertically inside a multiline draft:
 * - Non-collapsed selection never hijacks arrows.
 * - `ArrowUp` cycles when caret is on line 1 (no `\n` before caret).
 * - `ArrowDown` cycles only while actively browsing history AND caret is on the last line (no `\n` after caret).
 */
export function canCycleHistoryAtCaret(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  direction: ComposerHistoryDirection,
  isBrowsing: boolean,
): boolean {
  if (selectionStart !== selectionEnd) return false;
  const caret = Math.max(0, Math.min(value.length, selectionStart));

  if (direction === "up") {
    if (caret === 0) return true;
    return !value.slice(0, caret).includes("\n");
  }

  if (!isBrowsing) return false;
  if (caret >= value.length) return true;
  return !value.slice(caret).includes("\n");
}

/**
 * Computes the caret placement after recalling a history entry so repeated Up/Down never gets trapped:
 * - On `"up"`, places caret at end of line 1 (so another `ArrowUp` immediately steps further back).
 * - On `"down"`, places caret at end of text (so another `ArrowDown` immediately steps forward).
 */
export function computeHistoryCaretPosition(
  value: string,
  direction: ComposerHistoryDirection,
): number {
  if (direction === "up") {
    const firstNewline = value.indexOf("\n");
    return firstNewline === -1 ? value.length : firstNewline;
  }
  return value.length;
}

export interface ChatEscapeInterruptGuardInput {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  imeGuarded: boolean;
  visible: boolean;
  activeMode: "chat" | "term";
  focused: boolean;
  hostOnline: boolean;
  isShell: boolean;
  exitedToShell: boolean;
  sessionEnded: boolean;
  viewingSubagent: boolean;
  agentStatus: string | undefined;
  slashOpen: boolean;
  usageOpen: boolean;
  modelMenuOpen: boolean;
  findOpen: boolean;
  portalOpen: boolean;
  rewindOpen: boolean;
  killConfirmOpen: boolean;
  shellOverlayOpen: boolean;
  overlayOpenCount: number;
  hasBlockingDomOverlay: boolean;
  targetIsOtherEditable: boolean;
  targetInPaneOrBody: boolean;
}

/**
 * Pure cross-platform guard for bare `Escape` fast-interrupt in ChatUI:
 * triggers ONLY when this ChatUI pane is visible, focused, actively working,
 * not IME-guarded, and zero popups, menus, find bars, or overlays are open.
 */
export function shouldInterruptChatOnEscape(input: ChatEscapeInterruptGuardInput): boolean {
  if (input.defaultPrevented) return false;
  if (input.key !== "Escape") return false;
  if (input.metaKey || input.ctrlKey || input.altKey || input.shiftKey) return false;
  if (input.repeat) return false;
  if (input.isComposing || input.imeGuarded || input.keyCode === IME_PROCESS_KEY_CODE) return false;
  if (!input.visible || input.activeMode !== "chat" || !input.focused) return false;
  if (!input.hostOnline || input.isShell || input.exitedToShell || input.sessionEnded || input.viewingSubagent) {
    return false;
  }
  if (input.agentStatus !== "working") return false;
  if (
    input.slashOpen ||
    input.usageOpen ||
    input.modelMenuOpen ||
    input.findOpen ||
    input.portalOpen ||
    input.rewindOpen ||
    input.killConfirmOpen ||
    input.shellOverlayOpen ||
    input.overlayOpenCount > 0 ||
    input.hasBlockingDomOverlay
  ) {
    return false;
  }
  if (input.targetIsOtherEditable || !input.targetInPaneOrBody) return false;
  return true;
}
