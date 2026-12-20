import { useEffect, useState } from "react";
import { IS_HARMONY_TARGET, isH5Web, isHarmony, isTauri } from "./bridge";
import { recognizeWebDevice } from "./h5Identity";
import { createStore, settingsStore, type H5LayoutMode } from "./store";
import { clientConfigStore } from "./config";
import {
  NATIVE_POWER_STATE_EVENT,
  isWindowEffectivelyHidden,
  subscribeWindowVisibility,
} from "./energyClock";
import { native, onNativeEvent, type PowerState } from "./native";

/**
 * The one breakpoint table for JS and CSS (docs/design/desktop-v2.md section 3).
 * CSS mirrors these as `max-width: <bp - 0.02>px` so a width never falls between them.
 */
export const BP = {
  /** Below this: phone layout with a bottom tab bar (including HarmonyOS phones and narrow windows). */
  mobile: 860,
  /** Below this the sidebar folds to its icon rail on its own. */
  rail: 1100,
  /** From here on the roomiest sidebar and list widths. */
  wide: 1440,
} as const;

export type Tier = "mobile" | "rail" | "regular" | "wide";

export function tierFor(width: number, h5Mode: H5LayoutMode = "auto"): Tier {
  if (IS_HARMONY_TARGET || isHarmony()) {
    if (h5Mode === "mobile") return "mobile";
    if (h5Mode === "desktop") {
      if (width < BP.rail) return "rail";
      if (width < BP.wide) return "regular";
      return "wide";
    }
    if (width < BP.mobile) return "mobile";
    if (width < BP.rail) return "rail";
    if (width < BP.wide) return "regular";
    return "wide";
  }
  if (isH5Web()) {
    if (h5Mode === "mobile") return "mobile";
    if (h5Mode === "desktop") {
      if (width < BP.rail) return "rail";
      if (width < BP.wide) return "regular";
      return "wide";
    }
    if (typeof navigator !== "undefined" && recognizeWebDevice().formFactor === "mobile") {
      return "mobile";
    }
  }
  if (width < BP.mobile) return isTauri() ? "rail" : "mobile";
  if (width < BP.rail) return "rail";
  if (width < BP.wide) return "regular";
  return "wide";
}

/** Layout tier only; skips re-renders on pixel-level window resizes within the same tier. */
export function useViewportTier(): Tier {
  const h5Mode = settingsStore.use((s) => s.h5LayoutMode);
  const [tier, setTier] = useState<Tier>(() =>
    tierFor(typeof window !== "undefined" ? window.innerWidth : 1200, h5Mode),
  );
  useEffect(() => {
    setTier(tierFor(typeof window !== "undefined" ? window.innerWidth : 1200, h5Mode));
    let frame = 0;
    const onResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = tierFor(window.innerWidth, settingsStore.get().h5LayoutMode);
        setTier((prev) => (prev === next ? prev : next));
      });
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [h5Mode]);
  return tier;
}

export interface Viewport {
  width: number;
  height: number;
  tier: Tier;
}

function read(): Viewport {
  const width = typeof window !== "undefined" ? window.innerWidth : 1200;
  const height = typeof window !== "undefined" ? window.innerHeight : 800;
  return { width, height, tier: tierFor(width) };
}

/** Window size and layout tier; resize events are coalesced to one per frame. */
export function useViewport(): Viewport {
  const [vp, setVp] = useState(read);
  useEffect(() => {
    let frame = 0;
    const onResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = read();
        setVp((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
      });
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  return vp;
}

/** True while the window is hidden, minimised, or natively occluded; nothing should tick or animate then. */
export function useWindowHidden(): boolean {
  const [hidden, setHidden] = useState(() => isWindowEffectivelyHidden());
  useEffect(() => {
    setHidden(isWindowEffectivelyHidden());
    return subscribeWindowVisibility((nextHidden) => setHidden(nextHidden));
  }, []);
  return hidden;
}

/**
 * Keeps four root attributes current: `data-idle` while the window is hidden,
 * `data-blurred` while the window lacks OS focus, `data-user-idle` after 45s of
 * user inactivity while visible/focused, and `data-calm` when motion should be
 * reduced (OS setting or the app's energy saver).
 * CSS pauses/detaches endless animations under any of them so WebKit stops 120Hz wakeups.
 */
export const powerStore = createStore<{ onBattery: boolean; systemLowPower: boolean }>({ onBattery: false, systemLowPower: false });

export const USER_IDLE_TIMEOUT_MS = 45_000;
const USER_IDLE_MOVE_THROTTLE_MS = 1_000;

/**
 * Tracks OS window focus/blur and visibility on `doc.documentElement` via `data-blurred`
 * so visible-but-unfocused windows do not keep WebKit's display link ticking for endless animations.
 */
export function attachWindowBlurAttribute(
  win: Pick<Window, "addEventListener" | "removeEventListener">,
  doc: {
    documentElement: Pick<HTMLElement, "setAttribute" | "removeAttribute">;
    hasFocus: () => boolean;
    hidden?: boolean;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
  },
): () => void {
  const root = doc.documentElement;
  const apply = (blurred: boolean) => {
    if (blurred) {
      root.setAttribute("data-blurred", "");
      root.setAttribute("data-window-inactive", "true");
    } else {
      root.removeAttribute("data-blurred");
      root.removeAttribute("data-window-inactive");
    }
  };
  const sync = () => {
    apply(Boolean(doc.hidden) || !doc.hasFocus());
  };
  const onFocus = () => {
    apply(false);
  };
  const onBlur = () => {
    apply(true);
  };
  // Recover from lost WKWebView focus events (e.g. after closing a native menu, popover, or child WebView)
  // the moment the user clicks or types back inside the visible window.
  const onInteract = () => {
    if (!doc.hidden) apply(false);
  };
  sync();
  win.addEventListener("focus", onFocus);
  win.addEventListener("blur", onBlur);
  win.addEventListener("pointerdown", onInteract, { passive: true, capture: true });
  win.addEventListener("keydown", onInteract, { passive: true, capture: true });
  doc.addEventListener("visibilitychange", sync);
  return () => {
    win.removeEventListener("focus", onFocus);
    win.removeEventListener("blur", onBlur);
    win.removeEventListener("pointerdown", onInteract, { capture: true });
    win.removeEventListener("keydown", onInteract, { capture: true });
    doc.removeEventListener("visibilitychange", sync);
  };
}

/**
 * Sets `data-user-idle` on `doc.documentElement` after `idleMs` (default 25s) with no user input
 * (`pointerdown`, throttled `pointermove`, `keydown`, `wheel`), and clears it immediately on any
 * input or window focus so visible-and-focused idle windows stop 120Hz ProMotion wakeups.
 */
export function attachUserIdleAttribute(
  win: Pick<Window, "addEventListener" | "removeEventListener">,
  doc: {
    documentElement: Pick<HTMLElement, "setAttribute" | "removeAttribute">;
    hidden?: boolean;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
  },
  options?: {
    idleMs?: number;
    pointerMoveThrottleMs?: number;
    now?: () => number;
    setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  },
): () => void {
  const root = doc.documentElement;
  const idleMs = options?.idleMs ?? USER_IDLE_TIMEOUT_MS;
  const moveThrottleMs = options?.pointerMoveThrottleMs ?? USER_IDLE_MOVE_THROTTLE_MS;
  const nowFn = options?.now ?? (() => Date.now());
  const schedule = options?.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = options?.clearTimeoutFn ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  let timer: ReturnType<typeof setTimeout> | null = null;
  let isIdle = false;
  let lastMoveResetAt = 0;

  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const armTimer = () => {
    clearTimer();
    if (doc.hidden) return;
    timer = schedule(() => {
      timer = null;
      isIdle = true;
      root.setAttribute("data-user-idle", "");
    }, idleMs);
  };

  const markActive = () => {
    if (isIdle) {
      isIdle = false;
      root.removeAttribute("data-user-idle");
    }
    armTimer();
  };

  const onPointerMove = () => {
    const t = nowFn();
    if (!isIdle && t - lastMoveResetAt < moveThrottleMs) return;
    lastMoveResetAt = t;
    markActive();
  };

  const onVisibilityChange = () => {
    if (doc.hidden) clearTimer();
    else markActive();
  };

  root.removeAttribute("data-user-idle");
  armTimer();
  win.addEventListener("pointerdown", markActive, { passive: true, capture: true });
  win.addEventListener("pointermove", onPointerMove, { passive: true, capture: true });
  win.addEventListener("keydown", markActive, { passive: true, capture: true });
  win.addEventListener("wheel", markActive, { passive: true, capture: true });
  win.addEventListener("focus", markActive);
  doc.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    clearTimer();
    win.removeEventListener("pointerdown", markActive, { capture: true });
    win.removeEventListener("pointermove", onPointerMove, { capture: true });
    win.removeEventListener("keydown", markActive, { capture: true });
    win.removeEventListener("wheel", markActive, { capture: true });
    win.removeEventListener("focus", markActive);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    root.removeAttribute("data-user-idle");
  };
}

/**
 * `resources.lowPower`: "on" always; "auto" activates calm mode only when the OS explicitly
 * enters System Low Power Mode (never merely because a laptop is running on normal battery,
 * which otherwise froze all live status indicators and dynamic companion avatars).
 */
export function computeLowPowerActive(
  mode: "auto" | "on" | "off" | string,
  power: Pick<{ onBattery: boolean; systemLowPower: boolean }, "onBattery" | "systemLowPower">,
): boolean {
  return mode === "on" || (mode === "auto" && Boolean(power.systemLowPower));
}

export function useLowPower(): boolean {
  const mode = clientConfigStore.use((s) => s.config.resources.lowPower);
  const power = powerStore.use((s) => s);
  return computeLowPowerActive(mode, power);
}

// Pause dynamic companion motion ONLY when the window is genuinely hidden/minimized,
// explicit low-power/calm mode is active, or OS prefers-reduced-motion is enabled.
export const MOTION_PAUSE_ROOT_ATTRS = [
  "data-idle",
  "data-calm",
  "data-window-hidden",
] as const;

export function isMotionPausedInEnvironment(reducedMotion: boolean): boolean {
  if (reducedMotion) return true;
  if (typeof document === "undefined") return true;
  if (document.visibilityState !== "visible") return true;
  const root = document.documentElement;
  for (const attr of MOTION_PAUSE_ROOT_ATTRS) {
    const val = root.getAttribute(attr);
    if (val !== null && val !== "0" && val !== "false") return true;
  }
  return false;
}

export function useEnergyAttributes(): void {
  const hidden = useWindowHidden();
  const saver = useLowPower();
  // Read lightweight zero-disk-I/O power state on show and let Rust push `pocket:power-state`
  // updates on battery/low-power changes (eliminates the redundant 60s full `getResourceUsage` walk).
  useEffect(() => {
    let alive = true;
    const apply = (u: Pick<PowerState, "onBattery" | "systemLowPower"> | null | undefined) => {
      if (!alive || !u) return;
      const nextBattery = Boolean(u.onBattery);
      const nextLow = Boolean(u.systemLowPower);
      const cur = powerStore.get();
      if (cur.onBattery !== nextBattery || cur.systemLowPower !== nextLow) {
        powerStore.set({ onBattery: nextBattery, systemLowPower: nextLow });
      }
    };
    const offPush = onNativeEvent<PowerState>(NATIVE_POWER_STATE_EVENT, (p) => apply(p));
    if (!hidden) {
      void native.getPowerState().then((p) => {
        if (p) apply(p);
      });
    }
    return () => {
      alive = false;
      offPush();
    };
  }, [hidden]);
  useEffect(() => {
    const root = document.documentElement;
    if (hidden) root.setAttribute("data-idle", "");
    else root.removeAttribute("data-idle");
  }, [hidden]);
  useEffect(() => {
    const root = document.documentElement;
    if (saver) root.setAttribute("data-calm", "");
    else root.removeAttribute("data-calm");
  }, [saver]);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const offBlur = attachWindowBlurAttribute(window, document);
    const offUserIdle = attachUserIdleAttribute(window, document);
    return () => {
      offBlur();
      offUserIdle();
    };
  }, []);
}

/** Re-renders every `ms` while the window is visible, to keep "3 分钟前" labels honest. */
export function useVisibleTick(ms: number): number {
  const hidden = useWindowHidden();
  const [n, setN] = useState(0);
  useEffect(() => {
    if (hidden) return;
    setN((v) => v + 1);
    const t = setInterval(() => setN((v) => v + 1), ms);
    return () => clearInterval(t);
  }, [hidden, ms]);
  return n;
}
