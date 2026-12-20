/**
 * GPU-composited FLIP + spring-deceleration motion primitives for floating PiP surfaces.
 * Uses only `transform` and `opacity` (zero layout-thrashing keyframes, zero infinite animations)
 * and immediately bypasses motion during active pointer gestures or `prefers-reduced-motion: reduce`.
 */

export const PIP_EXPAND_DURATION_MS = 260;
export const PIP_COLLAPSE_DURATION_MS = 200;
export const PIP_TUCK_EXIT_DURATION_MS = 190;
export const PIP_RESTORE_ENTER_DURATION_MS = 260;
export const PIP_SNAP_DOCK_DURATION_MS = 220;

export const PIP_EXPAND_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const PIP_COLLAPSE_EASING = "cubic-bezier(0.4, 0, 0.2, 1)";
export const PIP_RESTORE_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

export interface PipRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PipFlipOrigin = "top right" | "top left";

const activeAnimations = new WeakMap<HTMLElement, Animation>();

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function cancelActivePipMotion(el: HTMLElement | null): void {
  if (!el) return;
  const prev = activeAnimations.get(el);
  if (prev) {
    try {
      prev.cancel();
    } catch {
      // ignore
    }
    activeAnimations.delete(el);
  }
}

/**
 * Pure FLIP inverse geometry calculation anchored at the surface's visual corner
 * (`top right` for default upper-right floating dock, `top left` for dragged/docked surfaces).
 */
export function computePipFlipTransform(
  first: PipRectLike,
  last: PipRectLike,
  origin: PipFlipOrigin,
): { dx: number; dy: number; sx: number; sy: number; transform: string; transformOrigin: PipFlipOrigin } | null {
  if (
    !Number.isFinite(first.width) ||
    !Number.isFinite(first.height) ||
    !Number.isFinite(last.width) ||
    !Number.isFinite(last.height) ||
    first.width < 4 ||
    first.height < 4 ||
    last.width < 4 ||
    last.height < 4
  ) {
    return null;
  }
  const sx = Math.max(0.12, Math.min(8, first.width / last.width));
  const sy = Math.max(0.12, Math.min(8, first.height / last.height));
  const dx =
    origin === "top right"
      ? first.left + first.width - (last.left + last.width)
      : first.left - last.left;
  const dy = first.top - last.top;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) {
    return null;
  }
  return {
    dx,
    dy,
    sx,
    sy,
    transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
    transformOrigin: origin,
  };
}

/** Runs a GPU-composited FLIP transition from `firstRect` to `el`'s newly committed layout rect. */
export function animatePipFlip(
  el: HTMLElement | null,
  firstRect: PipRectLike | null,
  opts: { durationMs: number; easing: string; origin: PipFlipOrigin },
): () => void {
  if (!el || !firstRect || prefersReducedMotion() || el.dataset.gesturing) {
    return () => {};
  }
  cancelActivePipMotion(el);
  const lastRect = el.getBoundingClientRect();
  const inv = computePipFlipTransform(firstRect, lastRect, opts.origin);
  if (!inv) return () => {};

  if (typeof el.animate !== "function") {
    return () => {};
  }

  const prevOrigin = el.style.transformOrigin;
  el.style.transformOrigin = inv.transformOrigin;
  el.dataset.pipAnimating = "flip";
  const anim = el.animate(
    [
      { transform: inv.transform },
      { transform: "translate3d(0px, 0px, 0px) scale(1, 1)" },
    ],
    {
      duration: opts.durationMs,
      easing: opts.easing,
      fill: "none",
    },
  );
  activeAnimations.set(el, anim);

  const cleanup = () => {
    if (activeAnimations.get(el) === anim) {
      activeAnimations.delete(el);
    }
    el.style.transformOrigin = prevOrigin;
    delete el.dataset.pipAnimating;
  };
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;

  return () => {
    try {
      anim.cancel();
    } catch {
      // ignore
    }
    cleanup();
  };
}

/** Runs a GPU-composited spring-deceleration entrance when restoring a PiP from the top bar. */
export function animatePipRestoreEnter(el: HTMLElement | null, origin: PipFlipOrigin = "top right"): () => void {
  if (!el || prefersReducedMotion() || el.dataset.gesturing || typeof el.animate !== "function") {
    return () => {};
  }
  cancelActivePipMotion(el);
  const prevOrigin = el.style.transformOrigin;
  el.style.transformOrigin = origin;
  el.dataset.pipAnimating = "enter";
  const anim = el.animate(
    [
      { transform: "translate3d(0px, -10px, 0px) scale(0.88)", opacity: 0 },
      { transform: "translate3d(0px, 0px, 0px) scale(1)", opacity: 1 },
    ],
    {
      duration: PIP_RESTORE_ENTER_DURATION_MS,
      easing: PIP_RESTORE_EASING,
      fill: "none",
    },
  );
  activeAnimations.set(el, anim);
  const cleanup = () => {
    if (activeAnimations.get(el) === anim) activeAnimations.delete(el);
    el.style.transformOrigin = prevOrigin;
    delete el.dataset.pipAnimating;
  };
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;
  return () => {
    try {
      anim.cancel();
    } catch {
      // ignore
    }
    cleanup();
  };
}

/** Runs a brief GPU-composited tuck exit animation toward the top-right header before unmounting. */
export function animatePipTuckExit(el: HTMLElement | null, onDone: () => void): () => void {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    if (el) delete el.dataset.pipAnimating;
    onDone();
  };

  if (!el || prefersReducedMotion() || el.dataset.gesturing || typeof el.animate !== "function") {
    finish();
    return () => {};
  }

  cancelActivePipMotion(el);
  const prevOrigin = el.style.transformOrigin;
  el.style.transformOrigin = "top right";
  el.dataset.pipAnimating = "tuck-exit";
  const anim = el.animate(
    [
      { transform: "translate3d(0px, 0px, 0px) scale(1)", opacity: 1 },
      { transform: "translate3d(18px, -16px, 0px) scale(0.84)", opacity: 0 },
    ],
    {
      duration: PIP_TUCK_EXIT_DURATION_MS,
      easing: PIP_COLLAPSE_EASING,
      fill: "forwards",
    },
  );
  activeAnimations.set(el, anim);

  const fallbackTimer = setTimeout(() => {
    el.style.transformOrigin = prevOrigin;
    finish();
  }, PIP_TUCK_EXIT_DURATION_MS + 40);

  const finalize = () => {
    clearTimeout(fallbackTimer);
    if (activeAnimations.get(el) === anim) activeAnimations.delete(el);
    el.style.transformOrigin = prevOrigin;
    finish();
  };
  anim.onfinish = finalize;
  anim.oncancel = () => {
    clearTimeout(fallbackTimer);
    if (activeAnimations.get(el) === anim) activeAnimations.delete(el);
    el.style.transformOrigin = prevOrigin;
    delete el.dataset.pipAnimating;
  };

  return () => {
    clearTimeout(fallbackTimer);
    try {
      anim.cancel();
    } catch {
      // ignore
    }
  };
}
