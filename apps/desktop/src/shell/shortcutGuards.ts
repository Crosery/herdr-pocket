import type { ShortcutId } from "./shortcuts";

/**
 * Selector matching ONLY real blocking modal dialogs / overlays that should suspend
 * global shell shortcuts (`Cmd+D`, `Cmd+Shift+D`, `Cmd+T`, `Cmd+W`, `Cmd+E`, etc.).
 *
 * Non-modal popovers (quota card, notifications queue, connection quick popover,
 * runtime popover, dropdowns, jump-to-line bar) deliberately omit `aria-modal="true"`
 * and `data-state="open"` and MUST NOT silently swallow window shortcuts.
 */
export const BLOCKING_MODAL_SELECTOR = [
  '[role="alertdialog"]:not([data-state="closed"]):not([hidden])',
  '[role="dialog"][aria-modal="true"]:not([data-state="closed"]):not([data-modal-suspended="true"]):not([hidden])',
  '[role="dialog"][data-state="open"]:not([aria-modal="false"]):not([data-modal-suspended="true"]):not([hidden])',
  '.v3-peek[role="dialog"]:not([hidden])',
].join(", ");

/** Returns true when a real blocking modal dialog is currently mounted and active. */
export function isBlockingModalDialogOpen(doc: Pick<Document, "querySelector"> | null = typeof document !== "undefined" ? document : null): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false;
  return Boolean(doc.querySelector(BLOCKING_MODAL_SELECTOR));
}

/**
 * Shortcuts that MUST execute strictly once per physical keypress (never repeat-storm
 * when the key is held down). Directional navigation/swap and tab cycling remain
 * repeatable so users can traverse smoothly.
 */
export const NON_REPEATABLE_SHORTCUTS: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  "newAgent",
  "newAgentDialog",
  "newSpace",
  "closeTab",
  "closeWholeTab",
  "splitRight",
  "splitDown",
  "zoomPane",
  "equalizeSplits",
  "unsplitTab",
  "togglePaneMode",
  "toggleTheme",
  "toggleSidebar",
  "togglePanel",
  "toggleGit",
  "toggleBrowser",
  "assistant",
  "openTasks",
  "palette",
  "jumpAgent",
  "settings",
  "shortcutHelp",
]);

export function isNonRepeatableShortcut(id: ShortcutId): boolean {
  return NON_REPEATABLE_SHORTCUTS.has(id);
}

/**
 * Defers focus restoration until after Radix Dialog's unmount effects remove
 * `aria-hidden="true"` from `#root`, preventing `focusElementSafely` from
 * rejecting the previously focused composer or xterm textarea.
 *
 * Skips restoring if another blocking modal opened or the user intentionally
 * moved focus to a specific element other than `document.body` / `documentElement`.
 */
export function scheduleDeferredFocusRestore(
  restore: (() => void) | null | undefined,
  fallback: () => void,
): () => void {
  if (typeof window === "undefined") {
    if (restore) restore();
    else fallback();
    return () => {};
  }
  let cancelled = false;
  let rafId: number | null = null;
  const run = () => {
    if (cancelled) return;
    if (isBlockingModalDialogOpen()) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const fellToBody =
      !active ||
      active === document.body ||
      active === document.documentElement;
    if (!fellToBody) return;
    if (restore) restore();
    else fallback();
  };
  queueMicrotask(() => {
    if (cancelled) return;
    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        run();
      });
    } else {
      run();
    }
  });
  return () => {
    cancelled = true;
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
}
