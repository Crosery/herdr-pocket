/** Interruptible, token-timed counterpart to declarative arrivals. Only
 * compositor properties change. Pause/visibility transitions finish in place. */
const pauseAttributes = [
  "data-app-focused", "data-idle", "data-calm", "data-blurred", "data-user-idle", "data-window-hidden",
];

export function pocketMotionAllowed() {
  const root = document.documentElement;
  return document.visibilityState === "visible" && root.dataset.windowHidden !== "1" &&
    root.dataset.appFocused !== "false" && !root.matches("[data-idle],[data-calm],[data-blurred],[data-user-idle]") &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export type PocketTravel = "arrive" | "return" | "navigate";

/** The production stylesheet can express the same time in fractional seconds. */
export function travelMilliseconds(token: string): number {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(token.trim());
  if (!match) return 0;
  return Number(match[1]) * (match[2] === "s" ? 1000 : 1);
}

export function playPocketTravel(
  node: HTMLElement, travel: PocketTravel, frames: Keyframe[], onDone?: () => void,
): Animation | undefined {
  const style = getComputedStyle(node);
  const duration = travelMilliseconds(style.getPropertyValue("--travel-" + travel));
  if (!node.animate || !pocketMotionAllowed() || !(duration > 0) || node.closest("[inert]:not(.ap-return-surface)")) {
    onDone?.();
    return;
  }
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  const easing = travel === "return" ? "--ease-return" : "--ease-out";
  const movement = node.animate(frames, {duration, easing:style.getPropertyValue(easing).trim() || "ease-out"});
  // Anchor to this paint, not the later compositor acknowledgement. A quick
  // reversal must be able to read the elapsed time on the very next frame.
  const start = document.timeline.currentTime;
  if (start !== null) movement.startTime = start;
  const skip = () => {
    if (!pocketMotionAllowed()) movement.cancel();
  };
  const watch = new MutationObserver(skip);
  watch.observe(document.documentElement, {attributes:true, attributeFilter:pauseAttributes});
  media.addEventListener("change", skip);
  document.addEventListener("visibilitychange", skip);
  const finish = () => {
    watch.disconnect();
    media.removeEventListener("change", skip);
    document.removeEventListener("visibilitychange", skip);
    onDone?.();
  };
  void movement.finished.then(finish, finish);
  return movement;
}
