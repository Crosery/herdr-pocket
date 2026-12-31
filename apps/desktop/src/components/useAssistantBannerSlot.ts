import { useLayoutEffect, useRef, type RefObject } from "react";
import { quotaAlertCenterStore } from "../lib/hostQuotasStore";
import { resolveStageRailReservedPx, type StageRailMode } from "../lib/assistantStageRail";
import { topBannerVisibilityStore } from "./PocketUI";
import "../styles/assistant-stage-clearance.css";

/** Direct chats mount beside the inert main pane. Track router children,
 * never the streaming message subtree. A loading room has no lane yet. */
export function observeAssistantLane(
  center: Element | null, anchors: (Element | null)[], measure: (lane: HTMLElement | null) => void,
) {
  let lane: HTMLElement | null = null;
  const sizes = new ResizeObserver(() => measure(lane));
  for (const anchor of anchors) if (anchor) sizes.observe(anchor);
  const bind = () => {
    if (lane) sizes.unobserve(lane);
    lane = center?.querySelector<HTMLElement>(":scope > .assistant-pane-root:not([inert]) > .asst-stage-lower") ?? null;
    if (lane) sizes.observe(lane);
    measure(lane);
  };
  bind();
  const rooms = center && new MutationObserver(bind);
  if (center) rooms?.observe(center, { childList: true });
  return () => {
    rooms?.disconnect();
    sizes.disconnect();
  };
}

/** The alert lives outside the stage. Give it a row after the identity, or
 * after the toolbar if the open panel has replaced the whole conversation. */
export function useAssistantBannerSlot(
  body: RefObject<HTMLElement | null>, exclusive: boolean, rail: StageRailMode, phoneWidth: number,
) {
  const { active, assistantMode } = topBannerVisibilityStore.use(s => s);
  const pending = quotaAlertCenterStore.use(s => s.alerts.length > 0);
  const reserved = useRef(false);
  useLayoutEffect(() => {
    // A modal temporarily hides the dock, not the unread alert. Retain an
    // existing slot behind it; never allocate one for a new, unseen alert.
    reserved.current = assistantMode && (active || (reserved.current && pending));
    const stage = body.current;
    const shell = stage?.closest<HTMLElement>(".v3");
    if (!reserved.current || !stage || !shell) return;
    const center = exclusive ? null : stage.querySelector(".v3-asst-center");
    const ear = exclusive || phoneWidth ? null : stage.querySelector<HTMLElement>(":scope > .asst-party-rail");
    const stop = observeAssistantLane(center, [stage, ear], lane => {
      // The direct-room alert is at toolbar height, next to the phone key.
      // While a room loads, the toolbar is also the only reliable anchor.
      shell.dataset.stageBanner = lane ? "chat" : "panel";
      const originTop = (lane ?? stage).getBoundingClientRect().top;
      const earRect = ear?.getBoundingClientRect();
      const bannerTop = originTop - (lane ? 44 : 0) + 4;
      const bannerBottom = bannerTop + 36;
      const besideEar =
        !lane ||
        lane.parentElement?.dataset.conversation === "direct" ||
        Boolean(earRect && bannerBottom > earRect.top && bannerTop < earRect.bottom);
      const start = ear && besideEar ? ear.offsetLeft + ear.offsetWidth : phoneWidth;
      const right = exclusive ? 0 : resolveStageRailReservedPx(stage.clientWidth, rail);
      shell.style.setProperty("--asst-banner-start", (exclusive ? 0 : start) + "px");
      shell.style.setProperty("--asst-banner-end", right + "px");
      shell.style.setProperty("--asst-banner-origin", originTop + "px");
    });
    return () => {
      stop();
      delete shell.dataset.stageBanner;
      for (const name of ["start", "end", "origin"]) shell.style.removeProperty("--asst-banner-" + name);
    };
  }, [active, assistantMode, pending, body, exclusive, rail, phoneWidth]);
}
