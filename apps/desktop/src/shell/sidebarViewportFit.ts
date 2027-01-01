import { useEffect, useMemo, useRef, type FocusEvent, type PointerEvent, type RefObject, type UIEvent, type WheelEvent } from "react";
import type { SidebarScrollGuard } from "./sidebarScrollGuard";

/** Subpixel rounding tolerance for scroll edge detection (CSS pixels). */
export const SIDEBAR_SCROLL_EDGE_EPSILON_PX = 1;
/** Clip threshold matching layout acceptance checks (CSS pixels). */
export const SIDEBAR_CLIP_TOLERANCE_PX = 1;

export interface VerticalBounds {
  top: number;
  bottom: number;
}

export interface FitRowMetric extends VerticalBounds {
  /** True for group/machine headers that should not be orphaned at the bottom fold. */
  isHeader?: boolean;
}

export interface RowClipMetrics {
  visiblePx: number;
  cutTopPx: number;
  cutBottomPx: number;
  cutPx: number;
  clipped: boolean;
  fullyVisible: boolean;
}

export interface OverflowEdgeState {
  canScrollTop: boolean;
  canScrollBottom: boolean;
}

export interface SidebarBlockStyleMetrics {
  spacesAutoRatio: number;
  blockMinHeight: number;
  paddingBottom: number;
  revealPadTop: number;
  revealPadBottom: number;
}

function parseFiniteCssPx(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseFiniteCssRatio(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : 0;
}

/**
 * Reads layout tokens from real computed CSS styles (single source of truth in `shell.css`).
 */
export function readSidebarBlockStyleMetrics(
  blockEl: HTMLElement,
  bodyEl: HTMLElement | null,
): SidebarBlockStyleMetrics {
  const blockStyle = getComputedStyle(blockEl);
  const bodyStyle = bodyEl ? getComputedStyle(bodyEl) : null;
  const paddingBottom = bodyStyle ? parseFiniteCssPx(bodyStyle.paddingBottom) : 0;
  const revealPadTopRaw = bodyStyle?.getPropertyValue("--v3-reveal-pad-top").trim() ?? "";
  const revealPadBottomRaw = bodyStyle?.getPropertyValue("--v3-reveal-pad-bottom").trim() ?? "";
  return {
    spacesAutoRatio: parseFiniteCssRatio(blockStyle.getPropertyValue("--v3-spaces-auto-ratio")),
    blockMinHeight: parseFiniteCssPx(blockStyle.minHeight),
    paddingBottom,
    revealPadTop: revealPadTopRaw ? parseFiniteCssPx(revealPadTopRaw) : 0,
    revealPadBottom: revealPadBottomRaw ? parseFiniteCssPx(revealPadBottomRaw) : paddingBottom,
  };
}

/**
 * Measures how a row intersects a vertical scrollport (pure geometry).
 */
export function computeRowClipMetrics(
  row: VerticalBounds,
  viewport: VerticalBounds,
  tolerancePx = SIDEBAR_CLIP_TOLERANCE_PX,
): RowClipMetrics {
  const visiblePx = Math.max(0, Math.min(row.bottom, viewport.bottom) - Math.max(row.top, viewport.top));
  const cutTopPx = Math.max(0, viewport.top - row.top);
  const cutBottomPx = Math.max(0, row.bottom - viewport.bottom);
  const cutPx = Math.max(cutTopPx, cutBottomPx);
  const clipped = visiblePx > tolerancePx && cutPx > tolerancePx;
  const fullyVisible = row.top >= viewport.top - tolerancePx && row.bottom <= viewport.bottom + tolerancePx;
  return { visiblePx, cutTopPx, cutBottomPx, cutPx, clipped, fullyVisible };
}

/**
 * Determines whether a scrollport has real hidden overflow above or below the current view.
 */
export function computeOverflowEdgeState(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  epsilonPx = SIDEBAR_SCROLL_EDGE_EPSILON_PX,
): OverflowEdgeState {
  if (!Number.isFinite(clientHeight) || !Number.isFinite(scrollHeight) || clientHeight <= 0) {
    return { canScrollTop: false, canScrollBottom: false };
  }
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (maxScroll <= epsilonPx) {
    return { canScrollTop: false, canScrollBottom: false };
  }
  const clamped = Math.max(0, Math.min(maxScroll, scrollTop));
  return {
    canScrollTop: clamped > epsilonPx,
    canScrollBottom: maxScroll - clamped > epsilonPx,
  };
}

export interface WholeRowFitInput {
  /** Maximum total height available for the block (or scroll body when `headerHeight === 0`). */
  budget: number;
  /** Height consumed above `.v3-block-body` (`0` when budgeting `.v3-block-body` directly). */
  headerHeight: number;
  /** Row metrics relative to scroll content origin `0`. */
  rows: readonly FitRowMetric[];
  /** Bottom padding included when checking whether all content already fits without scrolling. */
  paddingBottom: number;
  /** Minimum usable height when expanded. */
  minHeight: number;
}

/**
 * Snaps an overflowing block/body height to the last whole row boundary within `budget`,
 * returning `null` when all rows + `paddingBottom` already fit without scrolling.
 * Avoids leaving an orphaned trailing header at the bottom fold when its child row does not fit.
 */
export function computeWholeRowFitHeight(input: WholeRowFitInput): number | null {
  const { budget, headerHeight, rows, paddingBottom, minHeight } = input;
  if (!Number.isFinite(budget) || budget <= 0 || rows.length === 0) return null;

  const valid = rows
    .filter((r) => Number.isFinite(r.top) && Number.isFinite(r.bottom) && r.bottom > 0 && r.bottom > r.top)
    .sort((a, b) => a.bottom - b.bottom || a.top - b.top);
  if (valid.length === 0) return null;

  const lastBottom = valid[valid.length - 1]!.bottom;
  const naturalTotal = Math.ceil(headerHeight + lastBottom + paddingBottom);
  if (naturalTotal <= budget) return null;

  // Snap to row bottom (excluding paddingBottom from the clipped viewport height)
  // so the next row cannot peek into bottom padding, while scrollHeight retains
  // paddingBottom breathing room at the very end of the scroll list.
  let bestNonHeader: number | null = null;
  let bestAny: number | null = null;
  for (let i = 0; i < valid.length; i += 1) {
    const row = valid[i]!;
    const candidate = Math.round(headerHeight + row.bottom);
    if (candidate <= budget) {
      bestAny = candidate;
      if (!row.isHeader) {
        bestNonHeader = candidate;
      }
    } else {
      break;
    }
  }

  const chosen = bestNonHeader ?? bestAny;
  if (chosen === null) {
    return Math.min(budget, Math.max(minHeight, 0)) > 0 ? Math.max(minHeight, budget) : budget;
  }
  return minHeight > 0 && bestNonHeader === null ? Math.max(minHeight, chosen) : chosen;
}

export interface SpacesAutoMaxHeightInput {
  /** Total height of `.v3-lists` container. */
  availableHeight: number;
  /** Height consumed above `.v3-block-body` (`.v3-block-head`, filter strip, borders). */
  headerHeight: number;
  /** Bottom offsets (or full metrics) of visible rows inside `.v3-block-body`. */
  itemBottoms: readonly number[];
  /** Bottom padding of `.v3-block-body` when all rows fit. */
  paddingBottom: number;
  /** Maximum fraction of `.v3-lists` read from `--v3-spaces-auto-ratio`. */
  maxRatio: number;
  /** Minimum height read from `.v3-block-spaces` computed `min-height`. */
  minHeight: number;
  /** Optional header flags aligned with `itemBottoms` to avoid orphaned machine rows. */
  isHeaderFlags?: readonly boolean[];
}

/**
 * Snaps the automatic max-height of the Spaces block to the last whole row boundary
 * within `floor(availableHeight * maxRatio)`, returning `null` when all rows already fit.
 */
export function computeSpacesAutoMaxHeight(input: SpacesAutoMaxHeightInput): number | null {
  const { availableHeight, headerHeight, itemBottoms, paddingBottom, maxRatio, minHeight, isHeaderFlags } = input;
  if (!Number.isFinite(availableHeight) || availableHeight <= 0 || !Number.isFinite(maxRatio) || maxRatio <= 0) {
    return null;
  }
  const budget = Math.floor(availableHeight * maxRatio);
  const rows: FitRowMetric[] = itemBottoms.map((bottom, idx) => ({
    top: 0,
    bottom,
    isHeader: Boolean(isHeaderFlags?.[idx]),
  }));
  // Keep valid top < bottom when callers only pass itemBottoms.
  const validRows = rows.filter((r) => Number.isFinite(r.bottom) && r.bottom > 0).map((r) => ({ ...r, top: r.bottom - 1 }));
  const snapped = computeWholeRowFitHeight({
    budget,
    headerHeight,
    rows: validRows,
    paddingBottom,
    minHeight,
  });
  return snapped === null ? null : Math.max(minHeight, snapped);
}

export interface RevealRowInput {
  currentScrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  row: VerticalBounds;
  padTop: number;
  padBottom: number;
}

/**
 * Computes the minimal clamped `scrollTop` that places `row` fully within
 * `[scrollTop + padTop, scrollTop + clientHeight - padBottom]`.
 * If `row` is taller than the padded viewport, aligns its top cleanly at `padTop`
 * so the title and action controls are never obscured.
 */
export function computeScrollTopToRevealRow(input: RevealRowInput): number {
  const { currentScrollTop, clientHeight, scrollHeight, row, padTop, padBottom } = input;

  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (maxScroll <= 0) return 0;

  const clampedCurrent = Math.max(0, Math.min(maxScroll, currentScrollTop));
  const safePadTop = Math.max(0, padTop);
  const safePadBottom = Math.max(0, padBottom);
  const usableHeight = Math.max(1, clientHeight - safePadTop - safePadBottom);
  const rowHeight = Math.max(0, row.bottom - row.top);

  const visibleTop = clampedCurrent + safePadTop;
  const visibleBottom = clampedCurrent + clientHeight - safePadBottom;

  if (rowHeight >= usableHeight || row.top < visibleTop) {
    return Math.max(0, Math.min(maxScroll, Math.floor(row.top - safePadTop)));
  }
  if (row.bottom > visibleBottom) {
    return Math.max(0, Math.min(maxScroll, Math.ceil(row.bottom + safePadBottom - clientHeight)));
  }
  return clampedCurrent;
}

/**
 * Measures row bounds inside a sidebar scroll body relative to content origin `0`.
 */
export function measureSidebarRowMetrics(
  bodyEl: HTMLElement | null,
  selector: string,
  headerSelector?: string,
): FitRowMetric[] {
  if (!bodyEl || typeof bodyEl.querySelectorAll !== "function") return [];
  const bodyRect = bodyEl.getBoundingClientRect();
  const scrollTop = bodyEl.scrollTop;
  const nodes = bodyEl.querySelectorAll<HTMLElement>(selector);
  const out: FitRowMetric[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const r = node.getBoundingClientRect();
    if (r.height <= 0) continue;
    out.push({
      top: r.top - bodyRect.top + scrollTop,
      bottom: r.bottom - bodyRect.top + scrollTop,
      isHeader: headerSelector ? node.matches(headerSelector) : false,
    });
  }
  return out;
}

/**
 * Reveals an element (such as an active Agent row or newly focused keyboard item)
 * cleanly within its sidebar scroll body using computed CSS scroll padding tokens.
 */
export function revealSidebarElement(
  blockEl: HTMLElement | null,
  bodyEl: HTMLElement | null,
  targetEl: HTMLElement | null,
): boolean {
  if (!bodyEl || !targetEl) return false;
  const bodyRect = bodyEl.getBoundingClientRect();
  const rowRect = targetEl.getBoundingClientRect();
  if (rowRect.height <= 0 || bodyRect.height <= 0) return false;
  const metrics = blockEl ? readSidebarBlockStyleMetrics(blockEl, bodyEl) : null;
  const currentScrollTop = bodyEl.scrollTop;
  const nextScrollTop = computeScrollTopToRevealRow({
    currentScrollTop,
    clientHeight: bodyEl.clientHeight,
    scrollHeight: bodyEl.scrollHeight,
    row: {
      top: rowRect.top - bodyRect.top + currentScrollTop,
      bottom: rowRect.bottom - bodyRect.top + currentScrollTop,
    },
    padTop: metrics?.revealPadTop ?? 0,
    padBottom: metrics?.revealPadBottom ?? 0,
  });
  if (Math.abs(nextScrollTop - currentScrollTop) >= SIDEBAR_SCROLL_EDGE_EPSILON_PX) {
    bodyEl.scrollTop = nextScrollTop;
    syncBlockScrollEdgeAttrs(blockEl, bodyEl);
    return true;
  }
  return false;
}

/**
 * Ensures the active Agent row inside `.v3-block-agents .v3-block-body` is fully visible
 * (zero top/bottom clipping) when returning from Assistant or Tasks mode.
 */
export function revealSidebarAgentRow(
  bodyEl: HTMLElement | null,
  agentKey: string | null,
  blockEl: HTMLElement | null = null,
): boolean {
  if (!bodyEl || !agentKey || typeof bodyEl.querySelectorAll !== "function") return false;
  const rows = bodyEl.querySelectorAll<HTMLElement>(".v3-agent[data-agent-key]");
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.getAttribute("data-agent-key") === agentKey) {
      return revealSidebarElement(blockEl, bodyEl, row);
    }
  }
  return false;
}

/**
 * Syncs `data-can-scroll-top` and `data-can-scroll-bottom` on a sidebar `.v3-block`
 * so bottom edge fades only render when real hidden content sits beneath the fold.
 */
export function syncBlockScrollEdgeAttrs(blockEl: HTMLElement | null, bodyEl: HTMLElement | null): OverflowEdgeState {
  if (!blockEl || !bodyEl) return { canScrollTop: false, canScrollBottom: false };
  const state = computeOverflowEdgeState(bodyEl.scrollTop, bodyEl.clientHeight, bodyEl.scrollHeight);
  const nextTop = state.canScrollTop ? "1" : "0";
  const nextBottom = state.canScrollBottom ? "1" : "0";
  if (blockEl.getAttribute("data-can-scroll-top") !== nextTop) {
    blockEl.setAttribute("data-can-scroll-top", nextTop);
  }
  if (blockEl.getAttribute("data-can-scroll-bottom") !== nextBottom) {
    blockEl.setAttribute("data-can-scroll-bottom", nextBottom);
  }
  return state;
}

function setOptionalCssVar(el: HTMLElement, name: string, pxValue: number | null): void {
  const next = pxValue === null ? "" : `${pxValue}px`;
  if (el.style.getPropertyValue(name) !== next) {
    if (next) el.style.setProperty(name, next);
    else el.style.removeProperty(name);
  }
}

/**
 * Creates readable DOM event bindings for a sidebar scroll body (scroll guard,
 * edge fade sync, and WCAG 2.2 SC 2.4.11 keyboard focus reveal).
 */
export function createSidebarScrollBodyHandlers(
  guard: SidebarScrollGuard,
  blockRef: RefObject<HTMLElement | null>,
  bodyRef: RefObject<HTMLDivElement | null>,
) {
  return {
    onScroll(e: UIEvent<HTMLDivElement>) {
      guard.onScroll(e.currentTarget);
      syncBlockScrollEdgeAttrs(blockRef.current, e.currentTarget);
    },
    onWheel(e: WheelEvent<HTMLDivElement>) {
      guard.onWheel(e.currentTarget, e.deltaY);
    },
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      guard.onPointerDown(e.currentTarget);
    },
    onFocus(e: FocusEvent<HTMLDivElement>) {
      const target = e.target as HTMLElement | null;
      if (!target || target === e.currentTarget) return;
      const revealTarget = target.closest<HTMLElement>(".v3-agent, .v3-row, .v3-group-head") ?? target;
      if (e.currentTarget.contains(revealTarget)) {
        revealSidebarElement(blockRef.current, bodyRef.current ?? e.currentTarget, revealTarget);
      }
    },
  };
}

export interface SidebarViewportFitOptions {
  listsRef: RefObject<HTMLDivElement | null>;
  spacesBlockRef: RefObject<HTMLElement | null>;
  spacesScrollGuard: SidebarScrollGuard;
  agentsScrollGuard: SidebarScrollGuard;
  collapsed: boolean;
  hasManualSpacesRatio: boolean;
  workbenchMode: string;
  activeAgentKey: string | null;
  layoutKey: string;
}

/**
 * Keeps auto-sized `.v3-block-spaces` and overflowing `.v3-block-agents .v3-block-body`
 * snapped to whole visible rows on resize/content updates (never slicing rows on the fold),
 * keeps scroll-edge fade attributes synchronized, reveals focused items (SC 2.4.11), and
 * scrolls the active Agent row into view when returning from Assistant or Tasks mode.
 */
export function useSidebarViewportFit(opts: SidebarViewportFitOptions) {
  const {
    listsRef,
    spacesBlockRef,
    spacesScrollGuard,
    agentsScrollGuard,
    collapsed,
    hasManualSpacesRatio,
    workbenchMode,
    activeAgentKey,
    layoutKey,
  } = opts;
  const spacesBodyRef = useRef<HTMLDivElement | null>(null);
  const agentsBlockRef = useRef<HTMLElement | null>(null);
  const agentsBodyRef = useRef<HTMLDivElement | null>(null);
  const prevWorkbenchModeRef = useRef(workbenchMode);

  const spacesScrollHandlers = useMemo(
    () => createSidebarScrollBodyHandlers(spacesScrollGuard, spacesBlockRef, spacesBodyRef),
    [spacesScrollGuard, spacesBlockRef],
  );
  const agentsScrollHandlers = useMemo(
    () => createSidebarScrollBodyHandlers(agentsScrollGuard, agentsBlockRef, agentsBodyRef),
    [agentsScrollGuard],
  );

  useEffect(() => {
    const prev = prevWorkbenchModeRef.current;
    prevWorkbenchModeRef.current = workbenchMode;
    if (prev !== "work" && workbenchMode === "work" && activeAgentKey) {
      revealSidebarAgentRow(agentsBodyRef.current, activeAgentKey, agentsBlockRef.current);
    }
  }, [workbenchMode, activeAgentKey]);

  useEffect(() => {
    const listsEl = listsRef.current;
    const spacesBlock = spacesBlockRef.current;
    const spacesBody = spacesBodyRef.current;
    const agentsBlock = agentsBlockRef.current;
    const agentsBody = agentsBodyRef.current;
    if (!listsEl) return;

    let rafId = 0;

    const applyFit = () => {
      rafId = 0;
      if (spacesBlock && spacesBody) {
        if (collapsed || hasManualSpacesRatio) {
          setOptionalCssVar(spacesBlock, "--v3-spaces-auto-max-h", null);
        } else {
          const availableHeight = listsEl.getBoundingClientRect().height;
          const headerHeight = spacesBody.offsetTop;
          const cssMetrics = readSidebarBlockStyleMetrics(spacesBlock, spacesBody);
          const rows = measureSidebarRowMetrics(
            spacesBody,
            ".v3-row, .v3-notice, .v3-empty-line",
            ".v3-row.v3-machine",
          );
          const autoMax = computeSpacesAutoMaxHeight({
            availableHeight,
            headerHeight,
            itemBottoms: rows.map((r) => r.bottom),
            isHeaderFlags: rows.map((r) => Boolean(r.isHeader)),
            paddingBottom: cssMetrics.paddingBottom,
            maxRatio: cssMetrics.spacesAutoRatio,
            minHeight: cssMetrics.blockMinHeight,
          });
          setOptionalCssVar(spacesBlock, "--v3-spaces-auto-max-h", autoMax);
        }
        syncBlockScrollEdgeAttrs(spacesBlock, spacesBody);
      }

      if (agentsBlock && agentsBody) {
        if (collapsed) {
          setOptionalCssVar(agentsBody, "--v3-agents-auto-max-h", null);
        } else {
          const availableBodyHeight = Math.floor(agentsBlock.getBoundingClientRect().height - agentsBody.offsetTop);
          const cssMetrics = readSidebarBlockStyleMetrics(agentsBlock, agentsBody);
          const rows = measureSidebarRowMetrics(
            agentsBody,
            ".v3-group-head, .v3-agent, .v3-empty-line",
            ".v3-group-head",
          );
          const fittedBody = computeWholeRowFitHeight({
            budget: availableBodyHeight,
            headerHeight: 0,
            rows,
            paddingBottom: cssMetrics.paddingBottom,
            minHeight: 0,
          });
          setOptionalCssVar(agentsBody, "--v3-agents-auto-max-h", fittedBody);
        }
        syncBlockScrollEdgeAttrs(agentsBlock, agentsBody);
      }
    };

    const scheduleFit = () => {
      if (rafId) return;
      rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(applyFit) : 0;
      if (!rafId) applyFit();
    };

    applyFit();

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleFit) : null;
    if (ro) {
      ro.observe(listsEl);
      if (spacesBlock) ro.observe(spacesBlock);
      if (agentsBlock) ro.observe(agentsBlock);
    }

    const mo = typeof MutationObserver === "function" ? new MutationObserver(scheduleFit) : null;
    if (mo) {
      if (spacesBody) mo.observe(spacesBody, { childList: true, subtree: true });
      if (agentsBody) mo.observe(agentsBody, { childList: true, subtree: true });
    }

    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      ro?.disconnect();
      mo?.disconnect();
      if (spacesBlock && (collapsed || hasManualSpacesRatio)) {
        setOptionalCssVar(spacesBlock, "--v3-spaces-auto-max-h", null);
      }
      if (agentsBody && collapsed) {
        setOptionalCssVar(agentsBody, "--v3-agents-auto-max-h", null);
      }
    };
  }, [
    listsRef,
    spacesBlockRef,
    spacesBodyRef,
    agentsBlockRef,
    agentsBodyRef,
    collapsed,
    hasManualSpacesRatio,
    layoutKey,
  ]);

  return {
    spacesBodyRef,
    agentsBlockRef,
    agentsBodyRef,
    spacesScrollHandlers,
    agentsScrollHandlers,
  };
}
