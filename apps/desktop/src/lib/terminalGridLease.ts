import { isInteractiveResizeActive, isSplitMotionActive } from "../shell/splitMotion";

export function ownsTerminalGrid(active: boolean, focused: boolean, doc: Pick<Document, "hidden" | "hasFocus">): boolean {
  return active && focused && !doc.hidden && doc.hasFocus();
}

/** The shell also animates a split after the JS transition has ended. Ignore
 * unrelated descendant animations (including an infinite blinking cursor). */
export function splitBoxInMotion(host: HTMLElement): boolean {
  const slot = host.closest(".v3-split-slot");
  return !!slot?.getAnimations?.().some((animation) => {
    const property = (animation as CSSTransition).transitionProperty;
    return (animation.playState === "running" || animation.pending) &&
      (property === "width" || property === "height" || property === "left" || property === "top");
  });
}

export function terminalGridInMotion(host: HTMLElement): boolean {
  return isSplitMotionActive() || isInteractiveResizeActive() || splitBoxInMotion(host);
}

type GridSample = "moving" | string | null;

interface ResizeDriver {
  read(): GridSample;
  publish(): void;
  request?: (fn: FrameRequestCallback) => number;
  cancel?: (id: number) => void;
}

/** A single writer for local and remote terminals. A layout is stable only
 * after the same box and cell grid straddle a paint, so ResizeObserver and
 * activation can converge. No polling when settled, hidden, or unfocused. */
export function createTerminalGridLease({
  read, publish, request = requestAnimationFrame, cancel = cancelAnimationFrame,
}: ResizeDriver) {
  let epoch = 0;
  let pulsing = false;
  let scheduled: number | null = null;
  let last: GridSample = null;

  function ask() {
    if (scheduled !== null || pulsing) return;
    const ticket = epoch;
    scheduled = request(() => {
      if (ticket !== epoch) return;
      scheduled = null;
      const sample = read();
      if (sample === null) {
        last = null;
      } else if (sample !== "moving" && sample === last) {
        last = null;
        publish();
      } else {
        last = sample;
        ask();
      }
    });
  }

  return {
    ask,
    get pending() { return scheduled !== null || pulsing; },
    // An orphaned virtual image can require a one-column SIGWINCH. Own
    // that temporary size before sending, so a fast hc echo is not taken
    // for another viewer's override. Restore only after the IPC settles.
    pulse(send: () => Promise<void>): boolean {
      if (scheduled !== null || pulsing) return false;
      const sample = read();
      if (sample === null || sample === "moving") return false;
      const ticket = epoch;
      pulsing = true;
      const restore = () => {
        if (ticket !== epoch) return;
        pulsing = false;
        ask();
      };
      try { void send().then(restore, restore); }
      catch { restore(); }
      return true;
    },
    cancel() {
      epoch++;
      pulsing = false;
      last = null;
      if (scheduled !== null) cancel(scheduled);
      scheduled = null;
    },
  };
}
