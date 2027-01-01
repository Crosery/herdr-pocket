/**
 * Single-source-of-truth height-budget helpers for ExperimentalSessionsHubWeb's
 * collapsible scope panel. Returns `null` when container height is unmeasured so
 * layout stays natural without guessing any device viewport height.
 */

import { evaluateQueuePillVisibility } from "./mobileScrollHysteresis";

export const H5_SCOPE_PANEL_MAX_H_CSS_VAR = "--mp-exp-scope-max-h";
export const H5_STAGE_MIN_H_CSS_VAR = "--mp-exp-stage-min-h";

/** Viewport height threshold (px) below which compact scope caps apply. */
export const H5_SHORT_VIEWPORT_MAX_HEIGHT_PX = 700;
/** Minimum usable sessions scroll height reserved when the container height is known. */
export const H5_SESSIONS_MIN_SCROLL_HEIGHT_PX = 220;
/** Cap ratios keeping scope selection scrollable without starving the session list. */
export const H5_SCOPE_MAX_HEIGHT_NORMAL_RATIO = 0.36;
export const H5_SCOPE_MAX_HEIGHT_NORMAL_CAP_PX = 260;
export const H5_SCOPE_MAX_HEIGHT_SHORT_RATIO = 0.34;
export const H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX = 200;
export const H5_SCOPE_MIN_HEIGHT_PX = 140;

export interface H5ScopePanelBudget {
  readonly scopeMaxHeightPx: number;
  readonly minScrollHeightPx: number;
}

export function computeH5ScopePanelBudget(containerHeightPx: number): H5ScopePanelBudget | null {
  if (!Number.isFinite(containerHeightPx) || containerHeightPx <= 0) return null;
  const isShort = containerHeightPx <= H5_SHORT_VIEWPORT_MAX_HEIGHT_PX;
  const ratio = isShort ? H5_SCOPE_MAX_HEIGHT_SHORT_RATIO : H5_SCOPE_MAX_HEIGHT_NORMAL_RATIO;
  const cap = isShort ? H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX : H5_SCOPE_MAX_HEIGHT_NORMAL_CAP_PX;
  const scopeMaxHeightPx = Math.max(
    H5_SCOPE_MIN_HEIGHT_PX,
    Math.min(cap, Math.round(containerHeightPx * ratio)),
  );
  const minScrollHeightPx = Math.min(
    H5_SESSIONS_MIN_SCROLL_HEIGHT_PX,
    Math.max(160, Math.round(containerHeightPx * H5_SCOPE_MAX_HEIGHT_NORMAL_RATIO)),
  );
  return { scopeMaxHeightPx, minScrollHeightPx };
}

export function applyH5ScopePanelBudget(el: HTMLElement | null): H5ScopePanelBudget | null {
  if (!el) return null;
  const budget = computeH5ScopePanelBudget(el.clientHeight);
  if (!budget) {
    el.style.removeProperty(H5_SCOPE_PANEL_MAX_H_CSS_VAR);
    el.style.removeProperty(H5_STAGE_MIN_H_CSS_VAR);
    return null;
  }
  el.style.setProperty(H5_SCOPE_PANEL_MAX_H_CSS_VAR, `${budget.scopeMaxHeightPx}px`);
  el.style.setProperty(H5_STAGE_MIN_H_CSS_VAR, `${budget.minScrollHeightPx}px`);
  return budget;
}

export function nextPastQueueState(
  scroll: HTMLElement,
  queue: HTMLElement | null,
  prevVisible: boolean,
): boolean {
  if (!queue) return false;
  return evaluateQueuePillVisibility(
    prevVisible,
    queue.getBoundingClientRect().bottom,
    scroll.getBoundingClientRect().top,
    0,
  );
}
