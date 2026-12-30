import { useCallback, useLayoutEffect, useRef } from "react";
import { playPocketTravel, pocketMotionAllowed } from "./PocketMotion";

type Position = { left: number; top: number; width: number; height: number };
type Flight = { node: HTMLElement; animation: Animation };
type Page = { key: string; depth: number; index: number };

function transform(from: Position, to: Position) {
  const x = to.left - from.left + (to.width - from.width) / 2;
  const y = to.top - from.top + (to.height - from.height) / 2;
  return `translate3d(${x}px,${y}px,0) scale(${to.width/from.width},${to.height/from.height})`;
}

/** The receiver owns the visual transition, not the active conversation.
 * Its entrance and exit never delay the modal's focus/interaction handoff. */
export function usePhoneMotion(page: Page, open: boolean) {
  const shell = useRef<HTMLDivElement | null>(null);
  const origin = useRef<Position | null>(null);
  const enteringFromEar = useRef(false);
  const entering = useRef<Animation | undefined>(undefined);
  const returning = useRef<Flight | null>(null);
  const pendingReturn = useRef<(() => void) | null>(null);
  const previous = useRef<Page | null>(null);
  const push = useRef<Animation | undefined>(undefined);

  const stopReturn = useCallback(() => {
    const flight = returning.current;
    if (!flight) return;
    returning.current = null;
    flight.animation.cancel();
    flight.node.remove();
  }, []);

  const remember = useCallback((key: HTMLElement) => {
    origin.current = key.getBoundingClientRect();
    enteringFromEar.current = true;
  }, []);

  const attach = useCallback((node: HTMLDivElement | null) => {
    shell.current = node;
    if (!node) return;
    const start = returning.current?.node.getBoundingClientRect() ?? (enteringFromEar.current ? origin.current : null);
    enteringFromEar.current = false;
    stopReturn();
    if (!start || !start.width || !pocketMotionAllowed()) return;
    const end = node.getBoundingClientRect();
    if (!end.width || !end.height) return;
    // Animate the physical rim, not the touch targets. The glass uses the
    // inverse of this same progress (also on a mid-flight reversal). Holding
    // a pointer down must never slide a neighbouring key under its release.
    const glass = node.querySelector<HTMLElement>(".ap-screen");
    if (!glass || typeof CSS.registerProperty !== "function") return;
    glass.style.setProperty("--rim-x", (end.left - start.left + (end.width - start.width) / 2) + "px");
    glass.style.setProperty("--rim-y", (end.top - start.top + (end.height - start.height) / 2) + "px");
    glass.style.setProperty("--rim-w", String(start.width / end.width - 1));
    glass.style.setProperty("--rim-h", String(start.height / end.height - 1));
    glass.dataset.arriving = "";
    entering.current = playPocketTravel(node, "arrive", [
      { transform: transform(end, start), "--rim-distance": "1" },
      { transform: "none", "--rim-distance": "0" },
    ], () => { delete glass.dataset.arriving; });
  }, [stopReturn]);

  const depart = useCallback(() => {
    const node = shell.current;
    const end = origin.current;
    if (!node || !end || !pocketMotionAllowed()) return;
    const start = node.getBoundingClientRect();
    if (!start.width || !start.height) return;
    const style = getComputedStyle(node);
    // Retain just the fitted casing. Never copy private messages, form fields,
    // attachment URLs, focusable controls, listeners or the modal overlay.
    stopReturn();
    const plate = document.createElement("div");
    plate.inert = true;
    plate.setAttribute("aria-hidden", "true");
    plate.className = "ap-return-surface";
    Object.assign(plate.style, {
      left: start.left+"px", top: start.top+"px", width: start.width+"px", height: start.height+"px",
      borderRadius: style.borderRadius, boxSizing: "border-box", border: style.border,
      background: style.getPropertyValue("--ap-screen"), boxShadow: style.boxShadow,
    });
    // Capture the starting geometry before unmount. Publish the inert plate only
    // after the live control has detached, still before the same browser paint.
    pendingReturn.current = () => {
      document.body.append(plate);
      const movement = playPocketTravel(plate, "return", [
        { transform: "none", opacity: 1 },
        { transform: transform(start, end), opacity: 0 },
      ], () => {
        plate.remove();
        if (returning.current?.node === plate) returning.current = null;
      });
      if (movement) returning.current = { node: plate, animation: movement };
    };
  }, [stopReturn]);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = open ? page : null;
    if (!open) {
      push.current?.cancel();
      entering.current?.cancel();
      const departNow = pendingReturn.current;
      pendingReturn.current = null;
      departNow?.();
      origin.current = null;
      return;
    }
    const node = shell.current;
    if (!node || !before || before.key === page.key || !pocketMotionAllowed()) return;
    const pane = node.querySelector<HTMLElement>(
      ".ap-identities, .ap-route-content:not([hidden]) > :is(.ap-body,.ap-studio,.ap-page)",
    );
    if (!pane) return;
    const direction = Math.sign(page.depth - before.depth || page.index - before.index);
    push.current?.cancel();
    if (!direction) return;
    // The directional inset is the same as the page gutter. No reflow, no
    // disappearing hit targets, and no second entrance for each row.
    const gutter = getComputedStyle(node).getPropertyValue("--ap-page-inset").trim();
    if (!gutter) return;
    push.current = playPocketTravel(pane, "navigate", [
      { transform: `translate3d(${direction < 0 ? "-" : ""}${gutter},0,0)` },
      { transform: "none" },
    ]);
  }, [page.key, page.depth, page.index, open]);

  useLayoutEffect(() => () => {
    stopReturn();
    pendingReturn.current = null;
    push.current?.cancel();
    entering.current?.cancel();
  }, [stopReturn]);

  return { shell, attach, remember, depart };
}
