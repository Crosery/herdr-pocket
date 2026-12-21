/**
 * Pure, deterministic structural focus-steal guard for desktop split panes and overlays.
 *
 * Uses strictly structural DOM / overlay / selection / active-pointer invariants — ZERO
 * hardcoded magic time windows — so programmatic auto-focus (e.g. when a split pane becomes
 * `focused` or switches `term -> chat`) never destroys a user's active text selection, drag
 * gesture, find bar input, dropdown/popover, modal, or sidebar search input.
 */

export interface FocusElementDescriptor {
  tagName?: string;
  isConnected?: boolean;
  isContentEditable?: boolean;
  tabIndex?: number;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  contains?(other: never): boolean;
}

export interface AutoFocusDecisionInput {
  target: FocusElementDescriptor | null;
  targetPane: FocusElementDescriptor | null;
  activeElement: FocusElementDescriptor | null;
  overlayCount: number;
  hasNonCollapsedSelection: boolean;
  pointerButtonsDown: number;
}

const INERT_OR_HIDDEN_SELECTOR = "[inert], .is-hidden, [aria-hidden='true']";
const TRANSIENT_SURFACE_SELECTOR =
  "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox'], [role='combobox'], .pk-dialog, .pk-modal, .pk-popover, .msd-popover, .v3-palette, .pane-find-bar, .cv-overlay-bar, .tb-drawer";
const PANE_CONTAINER_SELECTOR = ".v3-pane";

const INTERACTIVE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"]);
const INTERACTIVE_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "dialog",
  "alertdialog",
  "listbox",
  "slider",
  "spinbutton",
]);

function isElementInertOrHidden(el: FocusElementDescriptor | null): boolean {
  if (!el) return true;
  if (el.isConnected === false) return true;
  if (typeof el.closest === "function" && el.closest(INERT_OR_HIDDEN_SELECTOR)) {
    return true;
  }
  return false;
}

function isInteractiveElement(el: FocusElementDescriptor | null): boolean {
  if (!el) return false;
  const tag = (el.tagName ?? "").toUpperCase();
  if (INTERACTIVE_TAGS.has(tag)) return true;
  if (el.isContentEditable) return true;
  const role = el.getAttribute?.("role")?.trim().toLowerCase() ?? "";
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  if (typeof el.tabIndex === "number" && el.tabIndex >= 0 && tag !== "BODY" && tag !== "HTML") {
    return true;
  }
  return false;
}

/**
 * Decides deterministically whether a split pane may programmatically focus its primary input
 * (`composer` textarea or `xterm` textarea) without stealing focus from user interactions.
 */
export function shouldAutoFocusPaneTarget(input: AutoFocusDecisionInput): boolean {
  const { target, targetPane, activeElement, overlayCount, hasNonCollapsedSelection, pointerButtonsDown } = input;
  if (isElementInertOrHidden(target)) return false;
  if (overlayCount > 0) return false;
  if (hasNonCollapsedSelection) return false;
  if (pointerButtonsDown > 0) return false;
  if (!activeElement) return true;
  if (activeElement === target) return false;

  const activeTag = (activeElement.tagName ?? "").toUpperCase();
  if (activeTag === "BODY" || activeTag === "HTML") return true;

  // Never steal focus from a dialog, popover, dropdown menu, find bar, or task drawer.
  if (typeof activeElement.closest === "function" && activeElement.closest(TRANSIENT_SURFACE_SELECTOR)) {
    return false;
  }

  // If the user is actively interacting with a control, only allow focus handoff when
  // that control belongs to a DIFFERENT split pane (i.e. switching from Pane A -> Pane B).
  if (isInteractiveElement(activeElement)) {
    const activePane =
      typeof activeElement.closest === "function"
        ? (activeElement.closest(PANE_CONTAINER_SELECTOR) as FocusElementDescriptor | null)
        : null;
    if (!activePane) {
      // Focused in sidebar search, topbar, palette, settings, or another chrome input: never steal!
      return false;
    }
    if (
      targetPane &&
      (activePane === targetPane ||
        (typeof targetPane.contains === "function" && (targetPane.contains as (other: unknown) => boolean)(activeElement)))
    ) {
      // Focused on another interactive control inside this same pane (e.g. FindBar, button, dropdown): never steal!
      return false;
    }
    // Switching from another split pane's composer/terminal into this pane's primary input: allow handoff.
    return true;
  }

  return true;
}

// Track active pointer-button presses structurally via pointerId set (zero timers / magic windows).
const activePointerIds = new Set<number>();
let pointerTrackerInstalled = false;

export function ensurePointerSelectionTrackerInstalled(): void {
  if (pointerTrackerInstalled || typeof window === "undefined") return;
  pointerTrackerInstalled = true;
  const onDown = (e: PointerEvent) => {
    activePointerIds.add(e.pointerId);
  };
  const onRelease = (e: PointerEvent) => {
    activePointerIds.delete(e.pointerId);
  };
  const onClearAll = () => {
    activePointerIds.clear();
  };
  window.addEventListener("pointerdown", onDown, { capture: true, passive: true });
  window.addEventListener("pointerup", onRelease, { capture: true, passive: true });
  window.addEventListener("pointercancel", onRelease, { capture: true, passive: true });
  window.addEventListener("blur", onClearAll);
}

export function getActivePointerCount(): number {
  return activePointerIds.size;
}

/**
 * Browser-ready wrapper for `shouldAutoFocusPaneTarget`. Reads live DOM selection, active
 * pointer count, overlay depth, and pane containment without any heuristic time windows.
 */
export function canAutoFocusDomTarget(target: HTMLElement | null, overlayCount: number): boolean {
  if (!target || typeof document === "undefined") return false;
  ensurePointerSelectionTrackerInstalled();
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const hasNonCollapsedSelection = Boolean(sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().length > 0);
  const targetPane = target.closest(".v3-pane");
  return shouldAutoFocusPaneTarget({
    target,
    targetPane,
    activeElement: document.activeElement,
    overlayCount,
    hasNonCollapsedSelection,
    pointerButtonsDown: activePointerIds.size,
  });
}
