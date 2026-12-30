/**
 * Real-time trigger-rect portal anchoring for Assistant model & effort popovers.
 *
 * Design invariants:
 * - Measures the actual trigger element synchronously in `useLayoutEffect` before first paint
 *   so portaled popovers never flash at stale or `(0, 0)` coordinates.
 * - Tracks trigger + upstream/downstream layout containers via `ResizeObserver`, `visualViewport`
 *   resize/scroll, `window` resize/scroll, and ancestor CSS layout transitions (`transitionrun` /
 *   `transitionstart` / class & childList mutations) using a strictly bounded rAF window
 *   (`<= 520ms` or settled after 4 stable frames) with ZERO permanent idle rAF loop.
 * - Applies mid-transition coordinates directly to the portal DOM node to avoid 1-frame React
 *   re-render lag during 380ms sidebar / right-rail shifts and mid-transition reversals.
 * - Never auto-closes an open portal on layout transitions; restores keyboard focus to the exact
 *   trigger button on `Escape`.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { computeAnchoredPopoverBox } from "./botRoomGuards";

export interface AnchoredPopoverBox {
  left: number;
  bottom: number;
  maxWidth: number;
}

export interface AnchoredPopoverState<TMode extends string> {
  mode: TMode;
  box: AnchoredPopoverBox;
}

/** Max bounded rAF tracking window after a detected layout/CSS transition (covers 380ms rail shift + margin). */
export const POPOVER_TRANSITION_TRACK_MAX_MS = 520;
/** Stop bounded rAF early once consecutive frames report identical rects after the minimum settle window. */
const POPOVER_TRANSITION_MIN_MS = 120;
const POPOVER_STABLE_FRAME_LIMIT = 4;

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const UPSTREAM_LAYOUT_SELECTORS = [
  ".composer-card",
  ".asst-chat-column",
  ".assistant-pane-root",
  ".v3-asst-main",
  ".v3-asst-body",
  ".v3-main",
  ".v3",
] as const;

const SIBLING_LAYOUT_SELECTORS = [
  ".v3-dot-card",
  ".v3-sidebar",
] as const;

export function readAnchoredViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  const docEl = typeof document !== "undefined" ? document.documentElement : null;
  const width = docEl?.clientWidth || window.innerWidth || 1280;
  const height = docEl?.clientHeight || window.innerHeight || 800;
  return { width, height };
}

export function boxesNearlyEqual(a: AnchoredPopoverBox | null, b: AnchoredPopoverBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.left - b.left) < 0.05 &&
    Math.abs(a.bottom - b.bottom) < 0.05 &&
    Math.abs(a.maxWidth - b.maxWidth) < 0.05
  );
}

function collectObservedLayoutElements(anchorEl: HTMLElement): HTMLElement[] {
  const seen = new Set<HTMLElement>([anchorEl]);
  for (const sel of UPSTREAM_LAYOUT_SELECTORS) {
    const found = anchorEl.closest<HTMLElement>(sel);
    if (found) seen.add(found);
  }
  const shell = anchorEl.closest<HTMLElement>(".v3") ?? anchorEl.closest<HTMLElement>(".v3-asst-body");
  if (shell) {
    for (const sel of SIBLING_LAYOUT_SELECTORS) {
      const sib = shell.querySelector<HTMLElement>(sel);
      if (sib) seen.add(sib);
    }
  }
  if (typeof document !== "undefined" && document.documentElement) {
    seen.add(document.documentElement);
  }
  return [...seen];
}

/**
 * Computes the single-source portal geometry from live trigger rect + viewport size only.
 * Never reads historical or transform-scaled portal widths back as a new upper bound.
 */
export function measureAnchoredPopoverBox(
  anchorEl: Pick<HTMLElement, "getBoundingClientRect"> | null,
  preferredWidth: number,
  viewport: { width: number; height: number } = readAnchoredViewportSize(),
): AnchoredPopoverBox | null {
  if (!anchorEl) return null;
  const rect = anchorEl.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return computeAnchoredPopoverBox(rect, preferredWidth, viewport.width, viewport.height);
}

export function toAnchoredPopoverStyle(box: AnchoredPopoverBox): CSSProperties {
  return {
    left: box.left,
    bottom: box.bottom,
    width: box.maxWidth,
    maxWidth: box.maxWidth,
    transformOrigin: "bottom left",
    ["--asst-popover-width" as string]: `${box.maxWidth}px`,
    ["--composer-portal-left" as string]: `${box.left}px`,
  };
}

export function applyPortalStyles(el: HTMLElement | null, box: AnchoredPopoverBox): void {
  if (!el) return;
  el.style.left = `${box.left}px`;
  el.style.bottom = `${box.bottom}px`;
  el.style.width = `${box.maxWidth}px`;
  el.style.maxWidth = `${box.maxWidth}px`;
  el.style.transformOrigin = "bottom left";
  el.style.setProperty("--asst-popover-width", `${box.maxWidth}px`);
  el.style.setProperty("--composer-portal-left", `${box.left}px`);
}

export function useAnchoredPopoverPosition<TMode extends string>(opts: {
  mode: TMode | null;
  preferredWidth: number;
  anchorRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  portalRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onOverlayChange?: (delta: 1 | -1) => void;
}): AnchoredPopoverBox | null {
  const { mode, preferredWidth, anchorRef, containerRef, portalRef, onClose, onOverlayChange } = opts;
  const [state, setState] = useState<AnchoredPopoverState<TMode> | null>(null);
  const lastBoxRef = useRef<AnchoredPopoverBox | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOverlayChangeRef = useRef(onOverlayChange);
  onOverlayChangeRef.current = onOverlayChange;

  useIsoLayoutEffect(() => {
    if (!mode) {
      lastBoxRef.current = null;
      setState(null);
      return;
    }

    onOverlayChangeRef.current?.(1);

    const measure = (): AnchoredPopoverBox | null =>
      measureAnchoredPopoverBox(anchorRef.current ?? containerRef.current, preferredWidth, readAnchoredViewportSize());

    const syncNow = (commitState: boolean): boolean => {
      const next = measure();
      if (!next) return false;
      const changed = !boxesNearlyEqual(lastBoxRef.current, next);
      lastBoxRef.current = next;
      applyPortalStyles(portalRef.current, next);
      if (commitState || changed) {
        setState((prev) => (prev && prev.mode === mode && boxesNearlyEqual(prev.box, next) ? prev : { mode, box: next }));
      }
      return changed;
    };

    // Synchronous first-frame measurement before paint (zero stale/0px jump).
    syncNow(true);

    let rafId = 0;
    let trackDeadline = 0;
    let minTrackUntil = 0;
    let stableFrames = 0;
    let disposed = false;

    const stopTrack = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      stableFrames = 0;
    };

    const tick = (nowTs: number) => {
      rafId = 0;
      if (disposed) return;
      const changed = syncNow(false);
      if (changed) {
        stableFrames = 0;
      } else {
        stableFrames += 1;
      }
      const settled = nowTs >= minTrackUntil && stableFrames >= POPOVER_STABLE_FRAME_LIMIT;
      if (!settled && nowTs < trackDeadline) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        // Commit final settled box to React state so re-renders preserve exact coordinates.
        syncNow(true);
      }
    };

    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const startBoundedTrack = (durationMs = POPOVER_TRANSITION_TRACK_MAX_MS) => {
      if (disposed) return;
      syncNow(false);
      if (reducedMotion || typeof window.requestAnimationFrame !== "function") {
        syncNow(true);
        if (typeof window.requestAnimationFrame === "function" && !rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            if (!disposed) syncNow(true);
          });
        }
        return;
      }
      const nowTs = performance.now();
      trackDeadline = Math.max(trackDeadline, nowTs + durationMs);
      minTrackUntil = Math.max(minTrackUntil, nowTs + Math.min(POPOVER_TRANSITION_MIN_MS, durationMs));
      stableFrames = 0;
      if (!rafId) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    // Track initial mount briefly in case opening happens mid-rail/sidebar transition.
    startBoundedTrack(POPOVER_TRANSITION_TRACK_MAX_MS);

    const anchorEl = anchorRef.current ?? containerRef.current;
    const observedEls = anchorEl ? collectObservedLayoutElements(anchorEl) : [];
    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => startBoundedTrack(POPOVER_TRANSITION_TRACK_MAX_MS))
      : null;
    for (const el of observedEls) ro?.observe(el);

    const shellRoot = anchorEl?.closest<HTMLElement>(".v3") ?? anchorEl?.closest<HTMLElement>(".v3-asst-body") ?? document.body;
    const onTransition = () => startBoundedTrack(POPOVER_TRANSITION_TRACK_MAX_MS);
    const onTransitionEnd = () => {
      syncNow(true);
    };
    shellRoot?.addEventListener("transitionrun", onTransition, true);
    shellRoot?.addEventListener("transitionstart", onTransition, true);
    shellRoot?.addEventListener("transitionend", onTransitionEnd, true);
    shellRoot?.addEventListener("transitioncancel", onTransitionEnd, true);

    const mo = typeof MutationObserver !== "undefined" && shellRoot
      ? new MutationObserver(() => startBoundedTrack(POPOVER_TRANSITION_TRACK_MAX_MS))
      : null;
    if (mo && shellRoot) {
      const asstBody = anchorEl?.closest<HTMLElement>(".v3-asst-body");
      mo.observe(shellRoot, { attributes: true, attributeFilter: ["class", "style", "data-motion"] });
      if (asstBody && asstBody !== shellRoot) {
        mo.observe(asstBody, { attributes: true, childList: true, attributeFilter: ["class", "style", "data-motion"] });
      }
      const sidebar = shellRoot.querySelector<HTMLElement>(".v3-sidebar");
      if (sidebar) mo.observe(sidebar, { attributes: true, attributeFilter: ["class", "style"] });
    }

    const onViewportChange = () => startBoundedTrack(260);
    const onScroll = () => syncNow(false);

    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!containerRef.current?.contains(target) && !portalRef.current?.contains(target)) {
        onCloseRef.current();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const triggerToRestore = anchorRef.current;
      onCloseRef.current();
      if (triggerToRestore && typeof triggerToRestore.focus === "function") {
        window.requestAnimationFrame(() => triggerToRestore.focus({ preventScroll: true }));
      }
    };
    const onClosePopovers = () => onCloseRef.current();

    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onScroll, true);
    window.visualViewport?.addEventListener("resize", onViewportChange);
    window.visualViewport?.addEventListener("scroll", onViewportChange);
    window.addEventListener("pocket:close-popovers", onClosePopovers);

    return () => {
      disposed = true;
      stopTrack();
      ro?.disconnect();
      mo?.disconnect();
      shellRoot?.removeEventListener("transitionrun", onTransition, true);
      shellRoot?.removeEventListener("transitionstart", onTransition, true);
      shellRoot?.removeEventListener("transitionend", onTransitionEnd, true);
      shellRoot?.removeEventListener("transitioncancel", onTransitionEnd, true);
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onScroll, true);
      window.visualViewport?.removeEventListener("resize", onViewportChange);
      window.visualViewport?.removeEventListener("scroll", onViewportChange);
      window.removeEventListener("pocket:close-popovers", onClosePopovers);
      onOverlayChangeRef.current?.(-1);
    };
  }, [anchorRef, containerRef, mode, portalRef, preferredWidth]);

  return state && state.mode === mode ? state.box : null;
}
