import { useEffect, useRef } from "react";

/** Settle window (ms) before re-enabling row hover elevation & split-peer hover state after sidebar scroll stops. */
export const SIDEBAR_SCROLL_SETTLE_MS = 140;

export interface SidebarScrollGuard {
  /** Mark active scrolling on the container (`data-scrolling="1"`) and schedule settle release. */
  onScroll(el: HTMLElement | null): void;
  /** Immediately clear scrolling state on pointer interaction so clicks/drags never feel delayed. */
  onPointerDown(el: HTMLElement | null): void;
  /** True while the sidebar list is actively scrolling and hover/prefetch side effects should be suppressed. */
  isScrolling(): boolean;
  /** Cancel pending settle timers on unmount. */
  dispose(): void;
}

export function isInScrollingSidebarBody(el: Element | null | undefined): boolean {
  return el?.closest(".v3-block-body")?.getAttribute("data-scrolling") === "1";
}

export function createSidebarScrollGuard(settleMs = SIDEBAR_SCROLL_SETTLE_MS): SidebarScrollGuard {
  let scrolling = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEl: HTMLElement | null = null;

  const clear = (el?: HTMLElement | null) => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    scrolling = false;
    const target = el ?? lastEl;
    if (target && target.hasAttribute("data-scrolling")) {
      target.removeAttribute("data-scrolling");
    }
  };

  return {
    onScroll(el) {
      if (!el) return;
      lastEl = el;
      if (!scrolling) {
        scrolling = true;
        if (el.getAttribute("data-scrolling") !== "1") {
          el.setAttribute("data-scrolling", "1");
        }
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => clear(el), settleMs);
    },
    onPointerDown(el) {
      if (scrolling || timer !== null) clear(el);
    },
    isScrolling() {
      return scrolling;
    },
    dispose() {
      clear(lastEl);
      lastEl = null;
    },
  };
}

export function useSidebarScrollGuard(settleMs = SIDEBAR_SCROLL_SETTLE_MS): SidebarScrollGuard {
  const ref = useRef<SidebarScrollGuard | null>(null);
  const guard = (ref.current ??= createSidebarScrollGuard(settleMs));
  useEffect(() => () => guard.dispose(), [guard]);
  return guard;
}
