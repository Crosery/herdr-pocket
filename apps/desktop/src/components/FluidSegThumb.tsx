import { useEffect, useLayoutEffect, useRef } from "react";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface FluidSegThumbProps {
  /** Active segment key; transitions animate smoothly whenever this value changes. */
  activeKey: string;
  /** Selector matching the active segment button inside the parent track. */
  activeSelector?: string;
  /** Uniform inset (px) around the active button box for concentric inner pill framing. */
  insetPx?: number;
  /** CSS class controlling the elevated thumb appearance and spring transition. */
  className?: string;
  /** Optional data-testid for automated geometry & transition verification. */
  testId?: string;
}

const DEFAULT_ACTIVE_SELECTOR = ".is-active, .on, .active, [aria-selected='true']";

/**
 * GPU-composited sliding active thumb for desktop segmented controls.
 * Measures the active segment's real `offsetLeft`/`offsetWidth`/`offsetHeight` and stays
 * pixel-locked across ResizeObserver container queries, font loads, and zh/en labels.
 */
export function FluidSegThumb({
  activeKey,
  activeSelector = DEFAULT_ACTIVE_SELECTOR,
  insetPx = 1,
  className = "ctms-thumb",
  testId,
}: FluidSegThumbProps) {
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const mountedRef = useRef(false);
  const lastKeyRef = useRef(activeKey);
  const rafRef = useRef<number | null>(null);

  useIsomorphicLayoutEffect(() => {
    const thumb = thumbRef.current;
    const track = thumb?.parentElement;
    if (!thumb || !track) return;

    const scheduleEnableAnim = () => {
      if (typeof requestAnimationFrame !== "function") {
        thumb.dataset.anim = "1";
        return;
      }
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (thumbRef.current) thumbRef.current.dataset.anim = "1";
      });
    };

    const measure = (animate: boolean) => {
      const activeBtn = track.querySelector<HTMLElement>(activeSelector);
      if (!activeBtn) {
        thumb.style.opacity = "0";
        return;
      }
      const rawW = activeBtn.offsetWidth;
      const rawH = activeBtn.offsetHeight;
      if (rawW <= 0 || rawH <= 0) {
        thumb.style.opacity = "0";
        return;
      }
      const x = activeBtn.offsetLeft + insetPx;
      const y = activeBtn.offsetTop + insetPx;
      const w = Math.max(0, rawW - insetPx * 2);
      const h = Math.max(0, rawH - insetPx * 2);

      if (!animate) {
        thumb.dataset.anim = "0";
      } else {
        thumb.dataset.anim = "1";
      }
      thumb.style.width = `${w}px`;
      thumb.style.height = `${h}px`;
      thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      thumb.style.opacity = "1";
      if (!animate) scheduleEnableAnim();
    };

    const keyChanged = mountedRef.current && lastKeyRef.current !== activeKey;
    mountedRef.current = true;
    lastKeyRef.current = activeKey;
    measure(keyChanged);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(() => measure(false));
      ro.observe(track);
      const buttons = track.querySelectorAll<HTMLElement>("button");
      for (const btn of buttons) ro.observe(btn);
    }

    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) measure(false);
      });
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [activeKey, activeSelector, insetPx]);

  return (
    <span
      ref={thumbRef}
      className={className}
      data-testid={testId}
      data-active-key={activeKey}
      aria-hidden="true"
    />
  );
}
