import { useLayoutEffect, type RefObject } from "react";
import { resolveStageRailReservedPx, type StageRailMode } from "../lib/assistantStageRail";
import { topBannerVisibilityStore } from "./PocketUI";

/** The alert lives outside the stage. Give it a row after the identity, or
 * after the toolbar if the open panel has replaced the whole conversation. */
export function useAssistantBannerSlot(
  body: RefObject<HTMLElement | null>, exclusive: boolean, rail: StageRailMode, phoneWidth: number,
) {
  const visible = topBannerVisibilityStore.use(s => s.active && s.assistantMode);
  useLayoutEffect(() => {
    const stage = body.current;
    const shell = stage?.closest<HTMLElement>(".v3");
    if (!visible || !stage || !shell) return;
    const origin = exclusive ? stage : stage.querySelector<HTMLElement>(".asst-stage-lower");
    if (!origin) return;
    shell.dataset.stageBanner = exclusive ? "panel" : "chat";
    const measure = () => {
      const right = exclusive ? 0 : resolveStageRailReservedPx(stage.clientWidth, rail);
      shell.style.setProperty("--asst-banner-end", right + "px");
      shell.style.setProperty("--asst-banner-origin", origin.getBoundingClientRect().top + "px");
    };
    shell.style.setProperty("--asst-banner-start", (exclusive ? 0 : phoneWidth) + "px");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    if (origin !== stage) observer.observe(origin);
    return () => {
      observer.disconnect();
      delete shell.dataset.stageBanner;
      for (const name of ["start", "end", "origin"]) shell.style.removeProperty("--asst-banner-" + name);
    };
  }, [visible, body, exclusive, rail, phoneWidth]);
}
