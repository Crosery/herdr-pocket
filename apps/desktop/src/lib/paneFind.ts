/**
 * Unified cross-pane Cmd/Ctrl+F find bus, safe search matcher, focus restoration stack,
 * and pending Cmd+O -> Chat jump handoff store.
 *
 * Pure browser-safe module: zero React imports so Node unit/stress tests can import
 * and verify every primitive directly.
 */

import type { AgentSearchTarget } from "@herdr-pocket/protocol";
export { buildAgentSearchTarget, isAgentSearchOwner } from "@herdr-pocket/protocol";

export const PANE_FIND_EVENT = "pocket:pane-find";
/** Legacy terminal-search event name kept for backwards compatibility with existing listeners. */
export const TERM_SEARCH_EVENT = "pocket:term-search";

/** Maximum single-line selection length seeded into Find bars on Cmd/Ctrl+F. */
export const DEFAULT_SELECTION_SEED_MAX_CHARS = 200;
/** Maximum allowed pattern length in regex search mode to guard against pathological expressions. */
export const MAX_SAFE_REGEX_PATTERN_CHARS = 256;
/** Bounded depth of the focus restoration stack to prevent unbounded growth on missed cleanups. */
const MAX_FOCUS_RESTORE_STACK = 16;
/** Bounded LRU capacity for pending Cmd+O -> Chat content jump handoffs. */
const MAX_PENDING_CHAT_JUMPS = 32;

const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/g;
const LINE_BREAK_RE = /[\r\n]/;
const SELECTABLE_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", ""]);

export type PaneFindAction = "open" | "next" | "prev" | "close";

export interface PaneFindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const DEFAULT_PANE_FIND_OPTIONS: PaneFindOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
};

export interface PaneFindEventDetail {
  action: PaneFindAction;
  targetTabId?: string;
  targetPaneId?: string;
  targetAgentKey?: string;
  seedQuery?: string;
  targetEventId?: string;
}

export interface PendingChatJump extends Partial<AgentSearchTarget> {
  query: string;
  eventId?: string;
}

/**
 * Dispatches a unified pane-find event on `window`.
 * When `action === "open"` and no modal dialog is occluding the workspace, also emits
 * the legacy `TERM_SEARCH_EVENT` when targeting an agent pane (or unscoped open) for
 * backwards compatibility with legacy terminal search listeners.
 */
export function dispatchPaneFind(detail: PaneFindEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<PaneFindEventDetail>(PANE_FIND_EVENT, { detail }));
  const hasOpenDialog =
    typeof document !== "undefined" &&
    Boolean(document.querySelector('[role="dialog"][data-state="open"]'));
  const shouldEmitLegacyTermSearch =
    detail.action === "open" && !detail.targetEventId &&
    !hasOpenDialog &&
    (Boolean(detail.targetAgentKey) || (!detail.targetTabId && !detail.targetPaneId));
  if (shouldEmitLegacyTermSearch) {
    window.dispatchEvent(
      new CustomEvent(TERM_SEARCH_EVENT, {
        detail: {
          ...(detail.targetAgentKey ? { agentKey: detail.targetAgentKey } : {}),
          ...(detail.seedQuery !== undefined ? { seedQuery: detail.seedQuery } : {}),
          fromPaneFind: true,
        },
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Active Find Bar Registry (gates global Mod+G / Mod+Shift+G vs Git panel)
// ---------------------------------------------------------------------------

const activeFindCounts = new Map<string, number>();

/**
 * Registers an open find bar by `id` and returns an idempotent unregister callback.
 * While at least one find bar is registered, `isAnyPaneFindOpen()` returns `true`.
 */
export function registerActivePaneFind(id: string): () => void {
  const key = id || "pane-find";
  activeFindCounts.set(key, (activeFindCounts.get(key) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const cur = activeFindCounts.get(key) ?? 0;
    if (cur <= 1) activeFindCounts.delete(key);
    else activeFindCounts.set(key, cur - 1);
  };
}

export function isAnyPaneFindOpen(): boolean {
  return activeFindCounts.size > 0;
}

// ---------------------------------------------------------------------------
// Single-Line Selection Extraction (seeds Find without mutating Cmd+E)
// ---------------------------------------------------------------------------

/**
 * Safely reads the current selection text and returns trimmed text ONLY if it is
 * non-empty, strictly single-line (`!/[\r\n]/.test(raw)`), and `<= maxChars`.
 */
export function extractSingleLineSelection(maxChars = DEFAULT_SELECTION_SEED_MAX_CHARS): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.floor(maxChars);
  let raw = "";
  if (typeof window !== "undefined" && typeof window.getSelection === "function") {
    try {
      raw = window.getSelection()?.toString() ?? "";
    } catch {
      raw = "";
    }
  }
  if (!raw && typeof document !== "undefined") {
    const active = document.activeElement;
    if (active && typeof (active as HTMLTextAreaElement).value === "string") {
      const tag = active.tagName;
      const isTextArea = tag === "TEXTAREA";
      const isSafeInput =
        tag === "INPUT" &&
        SELECTABLE_INPUT_TYPES.has(((active as HTMLInputElement).type || "").toLowerCase());
      if (isTextArea || isSafeInput) {
        const input = active as HTMLTextAreaElement | HTMLInputElement;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (typeof start === "number" && typeof end === "number" && end > start) {
          raw = input.value.slice(start, end);
        }
      }
    }
  }
  if (!raw || LINE_BREAK_RE.test(raw)) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > limit) return "";
  return trimmed;
}

// ---------------------------------------------------------------------------
// Safe Search Matcher (Case-Sensitive / Unicode Whole-Word / Bounded Regex)
// ---------------------------------------------------------------------------

function escapeRegExpLiteral(input: string): string {
  return input.replace(REGEX_META_CHARS, "\\$&");
}

/**
 * Compiles a safe global `RegExp` for pane search supporting case sensitivity,
 * Unicode-aware whole-word boundaries, and bounded regex syntax (`<= 256` chars).
 * Never throws on malformed user regex input.
 */
export function buildSafeSearchMatcher(
  query: string,
  opts: Partial<PaneFindOptions> = DEFAULT_PANE_FIND_OPTIONS,
): { regex: RegExp | null; error?: string } {
  if (!query) return { regex: null };
  const caseSensitive = Boolean(opts.caseSensitive);
  const wholeWord = Boolean(opts.wholeWord);
  const useRegex = Boolean(opts.regex);

  if (useRegex && query.length > MAX_SAFE_REGEX_PATTERN_CHARS) {
    return {
      regex: null,
      error: `正则表达式过长（最多 ${MAX_SAFE_REGEX_PATTERN_CHARS} 个字符）`,
    };
  }

  const body = useRegex ? query : escapeRegExpLiteral(query);

  if (!wholeWord) {
    try {
      return { regex: new RegExp(body, caseSensitive ? "g" : "gi") };
    } catch (err) {
      return {
        regex: null,
        error: err instanceof Error ? err.message : "无效正则表达式",
      };
    }
  }

  // Whole-word mode: prefer Unicode-aware word boundary `(?<![\p{L}\p{N}_])...(?![\p{L}\p{N}_])`
  // so CJK, accented Latin, and symbol-ending tokens (e.g. `c++`) match accurately.
  if (useRegex) {
    // Validate user regex syntax independently first so invalid regexes report clean errors.
    try {
      new RegExp(body, caseSensitive ? "g" : "gi");
    } catch (err) {
      return {
        regex: null,
        error: err instanceof Error ? err.message : "无效正则表达式",
      };
    }
  }

  try {
    const unicodePattern = `(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`;
    return { regex: new RegExp(unicodePattern, caseSensitive ? "gu" : "giu") };
  } catch {
    // Fallback for regexes containing escapes disallowed under `/u` mode or older engines.
    try {
      const asciiBoundaryPattern = `\\b(?:${body})\\b`;
      return { regex: new RegExp(asciiBoundaryPattern, caseSensitive ? "g" : "gi") };
    } catch (err) {
      return {
        regex: null,
        error: err instanceof Error ? err.message : "无效正则表达式",
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Focus Restoration Stack (FindBar / Palette / SettingsFrame)
// ---------------------------------------------------------------------------

interface FocusRestoreEntry {
  token: symbol;
  el: Element | null;
}

const focusRestoreStack: FocusRestoreEntry[] = [];

function focusElementSafely(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  if (typeof el.closest === "function" && el.closest("[inert], .is-hidden, [aria-hidden='true']")) {
    return false;
  }
  const focusable = el as HTMLElement;
  if (typeof focusable.focus !== "function") return false;
  try {
    focusable.focus({ preventScroll: true });
  } catch {
    try {
      focusable.focus();
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Captures `el` (defaulting to `document.activeElement`) onto the focus restoration stack
 * before opening a transient surface (FindBar, Palette, SettingsFrame).
 *
 * Returns an idempotent restore callback that pops and focuses that specific entry if it has
 * not already been consumed by `restoreSavedFocus()`.
 */
export function pushFocusRestore(el?: Element | null): () => void {
  const captured =
    el !== undefined
      ? el
      : typeof document !== "undefined"
        ? document.activeElement
        : null;
  const entry: FocusRestoreEntry = { token: Symbol("focus-restore"), el: captured };
  focusRestoreStack.push(entry);
  while (focusRestoreStack.length > MAX_FOCUS_RESTORE_STACK) {
    focusRestoreStack.shift();
  }
  let consumed = false;
  return () => {
    if (consumed) return;
    consumed = true;
    const idx = focusRestoreStack.findIndex((item) => item.token === entry.token);
    if (idx < 0) return;
    focusRestoreStack.splice(idx, 1);
    focusElementSafely(entry.el);
  };
}

/**
 * Pops the topmost focus restoration entry and focuses it if still connected in the DOM.
 * Skips disconnected entries until a connected focusable target is restored or the stack empties.
 */
export function restoreSavedFocus(): boolean {
  while (focusRestoreStack.length > 0) {
    const entry = focusRestoreStack.pop()!;
    if (focusElementSafely(entry.el)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Pending Cmd+O -> Chat Jump Handoff Store
// ---------------------------------------------------------------------------

const pendingChatJumps = new Map<string, PendingChatJump>();

export function setPendingChatJump(agentKey: string, jump: PendingChatJump): void {
  const key = agentKey.trim();
  if (!key) return;
  if (pendingChatJumps.has(key)) pendingChatJumps.delete(key);
  pendingChatJumps.set(key, { ...jump });
  while (pendingChatJumps.size > MAX_PENDING_CHAT_JUMPS) {
    const oldest = pendingChatJumps.keys().next().value;
    if (oldest === undefined) break;
    pendingChatJumps.delete(oldest);
  }
}

export function consumePendingChatJump(agentKey: string): PendingChatJump | null {
  const key = agentKey.trim();
  if (!key) return null;
  const hit = pendingChatJumps.get(key);
  if (!hit) return null;
  pendingChatJumps.delete(key);
  return hit;
}

// ---------------------------------------------------------------------------
// Active / Visible Pane Target Guard
// ---------------------------------------------------------------------------

/**
 * Returns `true` when `el` is connected, visible (not in a hidden tab layer),
 * not occluded by an open modal dialog or peek overlay, and in the focused pane
 * when rendered inside a split layout.
 */
export function isPaneElementActive(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  if (typeof el.closest === "function") {
    if (el.closest(".v3-tab-layer.is-hidden") || el.closest("[hidden]")) return false;
  }
  if (typeof document !== "undefined") {
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"][data-state="open"]');
    if (openDialog && !openDialog.contains(el)) return false;
    const openPeek = document.querySelector<HTMLElement>(".v3-peek");
    if (openPeek && !openPeek.contains(el)) return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (el.offsetParent === null && style.position !== "fixed") return false;
  }
  if (typeof el.closest === "function") {
    const pane = el.closest<HTMLElement>(".v3-pane");
    if (pane && pane.classList.contains("is-split") && !pane.classList.contains("is-focused")) {
      return false;
    }
  }
  return true;
}

/** Resets in-memory registries for deterministic isolated unit tests. */
export function clearPaneFindStateForTest(): void {
  activeFindCounts.clear();
  focusRestoreStack.length = 0;
  pendingChatJumps.clear();
}
