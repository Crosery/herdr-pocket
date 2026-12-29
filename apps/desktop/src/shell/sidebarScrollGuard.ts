import { useEffect, useRef } from "react";

/** Settle window (ms) before re-enabling row hover elevation, split-peer hover & native tooltips after sidebar scroll stops. */
export const SIDEBAR_SCROLL_SETTLE_MS = 140;

export interface SidebarScrollGuard {
  /** Mark active scrolling on the container (`data-scrolling="1"`), dismiss lingering native tooltips, and schedule settle release. */
  onScroll(el: HTMLElement | null): void;
  /** Dismiss lingering native tooltips on vertical wheel/trackpad start over a scrollable list before rows shift under cursor. */
  onWheel(el: HTMLElement | null, deltaY: number): void;
  /** Immediately clear scrolling state on pointer interaction so clicks/drags never feel delayed. */
  onPointerDown(el: HTMLElement | null): void;
  /** True while the sidebar list is actively scrolling and hover/prefetch side effects should be suppressed. */
  isScrolling(): boolean;
  /** Cancel pending settle timers and restore suppressed tooltips on unmount. */
  dispose(): void;
}

export function isInScrollingSidebarBody(el: Element | null | undefined): boolean {
  return el?.closest(".v3-block-body")?.getAttribute("data-scrolling") === "1";
}

interface SuppressedTooltipEntry {
  node: Element;
  title: string;
}

export function createSidebarScrollGuard(
  settleMs = SIDEBAR_SCROLL_SETTLE_MS,
  onScrollStart?: () => void,
): SidebarScrollGuard {
  let scrolling = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEl: HTMLElement | null = null;
  let suppressedTooltips: SuppressedTooltipEntry[] = [];

  const suppressTooltips = (el: HTMLElement) => {
    if (typeof el.querySelectorAll !== "function") return;
    const nodes = el.querySelectorAll("[title]");
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const title = node.getAttribute("title");
      if (title !== null) {
        suppressedTooltips.push({ node, title });
        node.removeAttribute("title");
      }
    }
  };

  const restoreTooltips = () => {
    if (suppressedTooltips.length === 0) return;
    const pending = suppressedTooltips;
    suppressedTooltips = [];
    for (let i = 0; i < pending.length; i += 1) {
      const { node, title } = pending[i]!;
      if (node.isConnected !== false && !node.hasAttribute("title")) {
        node.setAttribute("title", title);
      }
    }
  };

  const clear = (el?: HTMLElement | null) => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    scrolling = false;
    restoreTooltips();
    const target = el ?? lastEl;
    if (target && target.hasAttribute("data-scrolling")) {
      target.removeAttribute("data-scrolling");
    }
  };

  const enterScroll = (el: HTMLElement) => {
    lastEl = el;
    if (!scrolling) {
      scrolling = true;
      if (el.getAttribute("data-scrolling") !== "1") {
        el.setAttribute("data-scrolling", "1");
      }
      suppressTooltips(el);
      onScrollStart?.();
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => clear(el), settleMs);
  };

  return {
    onScroll(el) {
      if (!el) return;
      enterScroll(el);
    },
    onWheel(el, deltaY) {
      if (!el || Math.abs(deltaY) < 0.5) return;
      if (typeof el.scrollHeight === "number" && typeof el.clientHeight === "number" && el.scrollHeight <= el.clientHeight) {
        return;
      }
      enterScroll(el);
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

export function useSidebarScrollGuard(
  settleMs = SIDEBAR_SCROLL_SETTLE_MS,
  onScrollStart?: () => void,
): SidebarScrollGuard {
  const onScrollStartRef = useRef(onScrollStart);
  onScrollStartRef.current = onScrollStart;
  const ref = useRef<SidebarScrollGuard | null>(null);
  const guard = (ref.current ??= createSidebarScrollGuard(settleMs, () => onScrollStartRef.current?.()));
  useEffect(() => () => guard.dispose(), [guard]);
  return guard;
}
