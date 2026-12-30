import { useCallback, useEffect, useMemo, useState } from "react";
import { browserPanelIds } from "./bridge";
import { BrowserHubPreviewBudget } from "./browserHubPreviewBudget";
import { captureNativeSpacePreview, clearBrowserSpacePreviews } from "./browserSpaces";

/** One intersection observer for the entire overview. Only visible cards own snapshot work. */
export function observeBrowserCards(root: HTMLElement, queue: BrowserHubPreviewBudget): () => void {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-native-preview]"));
  if (!nodes.length) {
    queue.setVisible([]);
    return () => {};
  }
  let alive = true;
  const ids = (items: Iterable<HTMLElement>) => Array.from(items, (x) => x.dataset.nativePreview!).filter(Boolean);
  if (typeof IntersectionObserver !== "undefined") {
    const visible = new Set<HTMLElement>();
    const observer = new IntersectionObserver((changes) => {
      if (!alive) return;
      for (const change of changes) {
        const el = change.target as HTMLElement;
        if (change.isIntersecting && change.intersectionRatio > 0) visible.add(el);
        else visible.delete(el);
      }
      queue.setVisible(ids(visible));
    }, { root, threshold: [0, 0.01] });
    for (const node of nodes) observer.observe(node);
    return () => { alive = false; observer.disconnect(); queue.setVisible([]); };
  }
  // Older shells: still avoid all-card IPC; coalesce scroll measurements to a frame.
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!alive) return;
      const bounds = root.getBoundingClientRect();
      queue.setVisible(ids(nodes.filter((node) => {
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > bounds.top && r.top < bounds.bottom &&
          r.right > bounds.left && r.left < bounds.right;
      })));
    });
  };
  root.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  schedule();
  return () => {
    alive = false;
    if (frame) cancelAnimationFrame(frame);
    root.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    queue.setVisible([]);
  };
}

export function useBrowserHubPreviews(enabled: boolean, panelKey: string) {
  // PocketModal's portal can attach after the parent's first effect.
  const [root, scroll] = useState<HTMLDivElement | null>(null);
  const budget = useMemo(() => new BrowserHubPreviewBudget(browserPanelIds, captureNativeSpacePreview), []);
  const refresh = useCallback(() => {
    if (!enabled || document.hidden) return Promise.resolve();
    return budget.refresh();
  }, [enabled, budget]);
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => { if (document.hidden) budget.pause(); };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      budget.pause();
      clearBrowserSpacePreviews();
    };
  }, [budget, enabled]);
  useEffect(() => {
    if (!root || !enabled) return;
    return observeBrowserCards(root, budget);
  }, [root, budget, enabled, panelKey]);
  return { scroll, refresh };
}
