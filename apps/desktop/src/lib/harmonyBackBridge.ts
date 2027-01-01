/**
 * HarmonyOS NEXT back-gesture & explicit theme-sync bridge.
 *
 * - Registers `window.__POCKET_HANDLE_BACK__` so ArkUI `onBackPress()` can dismiss
 *   the topmost open modal, drawer, menu, or popover via Escape before falling back
 *   to WebView history navigation or moving the app to background.
 * - Watches `<html data-theme="light|dark">` mutations and forwards explicit theme
 *   changes to `window.PocketHarmony.setTheme(...)` so ArkWeb status bar & native
 *   window chrome match the web UI without auto double-darkening.
 */

export type HarmonyThemeMode = "light" | "dark" | "system";

interface HarmonyBridgeExtras {
  setTheme?: (mode: HarmonyThemeMode) => void;
  getTheme?: () => string;
  copyText?: (text: string) => boolean;
}

declare global {
  interface Window {
    __POCKET_HANDLE_BACK__?: () => boolean;
  }
}

const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-radix-popper-content-wrapper]',
  '[aria-modal="true"]',
  "dialog[open]",
].join(", ");

function getHarmonyExtras(): HarmonyBridgeExtras | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { PocketHarmony?: HarmonyBridgeExtras }).PocketHarmony;
}

function isOpenOverlayVisible(el: Element): boolean {
  const state = el.getAttribute?.("data-state");
  if (state === "closed") return false;
  if (el.getAttribute?.("aria-hidden") === "true") return false;
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden) return false;
  return true;
}

function getVisibleOverlays(): Element[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return [];
  }
  const nodes = document.querySelectorAll(OVERLAY_SELECTOR);
  const open: Element[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node && isOpenOverlayVisible(node)) open.push(node);
  }
  return open;
}

function getNumericZIndex(el: Element): number {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return 0;
  }
  try {
    const raw = window.getComputedStyle(el).zIndex;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function pickTopmostOverlay(overlays: Element[]): Element | undefined {
  if (overlays.length === 0) return undefined;
  let best = overlays[overlays.length - 1]!;
  let bestZ = getNumericZIndex(best);
  // Prefer highest computed z-index; break ties by later DOM order (portal stack order).
  for (let i = overlays.length - 2; i >= 0; i -= 1) {
    const candidate = overlays[i]!;
    const z = getNumericZIndex(candidate);
    if (z > bestZ) {
      best = candidate;
      bestZ = z;
    }
  }
  return best;
}

function resolveBackDispatchTarget(overlays: Element[]): EventTarget {
  const active = document.activeElement;
  const topmost = pickTopmostOverlay(overlays);
  if (topmost) {
    if (active && typeof topmost.contains === "function" && topmost.contains(active) && typeof active.dispatchEvent === "function") {
      return active;
    }
    if (typeof topmost.dispatchEvent === "function") {
      return topmost;
    }
  }
  if (active && typeof active.dispatchEvent === "function") {
    return active;
  }
  return document;
}

function normalizeThemeAttr(raw: string | null | undefined): HarmonyThemeMode {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "dark") return "dark";
  if (clean === "light") return "light";
  return "system";
}

/** Pushes the active web theme (`light` | `dark` | `system`) to HarmonyOS native window chrome. */
export function syncHarmonyTheme(mode?: HarmonyThemeMode): HarmonyThemeMode {
  const resolved: HarmonyThemeMode =
    mode ??
    (typeof document !== "undefined"
      ? normalizeThemeAttr(document.documentElement?.getAttribute?.("data-theme"))
      : "system");
  const bridge = getHarmonyExtras();
  if (typeof bridge?.setTheme === "function") {
    try {
      bridge.setTheme(resolved);
    } catch {
      // Ignore native bridge failures outside HarmonyOS or on older shells.
    }
  }
  return resolved;
}

/** Safely copies text through HarmonyOS pasteboard when available. */
export function copyHarmonyText(text: string): boolean {
  const bridge = getHarmonyExtras();
  if (typeof bridge?.copyText !== "function") return false;
  try {
    return Boolean(bridge.copyText(text));
  } catch {
    return false;
  }
}

/**
 * Handles a HarmonyOS back gesture/button press by dispatching a cancelable Escape
 * keydown to the active element (or document). Returns `true` when a handler
 * prevented default or an open modal/drawer/popover was dismissed.
 */
export function handleHarmonyBackPress(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  const beforeOverlays = getVisibleOverlays();
  const beforeCount = beforeOverlays.length;
  const target: EventTarget = resolveBackDispatchTarget(beforeOverlays);
  const EventCtor =
    typeof KeyboardEvent === "function"
      ? KeyboardEvent
      : (window as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent;
  if (typeof EventCtor !== "function") {
    return false;
  }
  const escEvent = new EventCtor("keydown", {
    key: "Escape",
    code: "Escape",
    bubbles: true,
    cancelable: true,
  });
  let dispatchedResult = true;
  try {
    dispatchedResult = target.dispatchEvent(escEvent);
  } catch {
    return false;
  }
  if (!dispatchedResult || escEvent.defaultPrevented) {
    return true;
  }
  const afterCount = getVisibleOverlays().length;
  return beforeCount > 0 && afterCount < beforeCount;
}

/** Installs the HarmonyOS back-button hook and explicit theme observer. Returns a cleanup function. */
export function installHarmonyBackBridge(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const prevHandler = window.__POCKET_HANDLE_BACK__;
  window.__POCKET_HANDLE_BACK__ = handleHarmonyBackPress;

  let observer: MutationObserver | null = null;
  const bridge = getHarmonyExtras();
  if (typeof bridge?.setTheme === "function") {
    syncHarmonyTheme();
    const ObserverCtor =
      typeof MutationObserver === "function"
        ? MutationObserver
        : (window as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    const root = document.documentElement;
    if (typeof ObserverCtor === "function" && root) {
      observer = new ObserverCtor(() => {
        syncHarmonyTheme();
      });
      observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    }
  }

  return () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (window.__POCKET_HANDLE_BACK__ === handleHarmonyBackPress) {
      if (prevHandler) {
        window.__POCKET_HANDLE_BACK__ = prevHandler;
      } else {
        delete window.__POCKET_HANDLE_BACK__;
      }
    }
  };
}
