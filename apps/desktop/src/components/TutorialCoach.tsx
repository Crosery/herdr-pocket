import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Compass, Laptop, Smartphone, X } from "lucide-react";
import { PocketButton } from "./PocketUI";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementVisiblyFocusable(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") return false;
  return !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true";
}

function collectAllowedTourFocusables(cardEl: HTMLElement | null, view: ResolvedStepView): HTMLElement[] {
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const addNode = (node: HTMLElement) => {
    if (seen.has(node) || !isElementVisiblyFocusable(node)) return;
    seen.add(node);
    out.push(node);
  };
  const addSubtree = (root: HTMLElement | null) => {
    if (!root) return;
    if (root.matches(FOCUSABLE_SELECTOR)) addNode(root);
    for (const child of root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) {
      addNode(child);
    }
  };
  addSubtree(cardEl);
  const primaryTarget = queryVisibleTarget(view.selectors);
  addSubtree(primaryTarget);
  if (view.unionSelectors) {
    for (const sel of view.unionSelectors) {
      addSubtree(queryVisibleTarget([sel]));
    }
  }
  return out;
}

interface TargetRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ResolvedStepView {
  id: string;
  badge: string;
  icon: typeof Laptop;
  title: string;
  body: string;
  points?: string[];
  actionHint: string;
  /** Whether the user already triggered the real UI for this step (green confirmed pill). */
  triggered: boolean;
  /** CSS selector(s) in priority order to spotlight a REAL mounted DOM element. */
  selectors: string[];
  /** Optional list of selectors whose bounding boxes are unioned into one combined spotlight hole. */
  unionSelectors?: string[];
  /** Extra padding around the spotlight hole (smaller for modals, larger for small buttons). */
  pad?: number;
  /** Optional quick button inside the card that performs the real UI action for the user. */
  assistAction?: { label: string; run: () => void };
}

export function queryVisibleTarget(selectors: string[]): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const sel of selectors) {
    const nodes = document.querySelectorAll<HTMLElement>(sel);
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width >= 6 && r.height >= 6) {
        const style = window.getComputedStyle(el);
        if (style.display !== "none" && style.visibility !== "hidden") {
          return el;
        }
      }
    }
  }
  return null;
}

function rectsOverlapArea(
  a: { left: number; top: number; width: number; height: number },
  b: { left: number; top: number; width: number; height: number },
): number {
  const x = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  return x * y;
}

function computeCardPlacement(
  rect: TargetRect | null,
  cardW: number,
  cardH: number,
  mobileLayout: boolean,
): { left: number; top: number; width: number } {
  if (typeof window === "undefined") {
    return { left: 16, top: 80, width: cardW };
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const gap = 14;
  const w = Math.min(cardW, vw - margin * 2);
  const h = Math.min(cardH, vh - margin * 2);

  if (!rect) {
    return {
      left: Math.round(Math.max(margin, (vw - w) / 2)),
      top: Math.round(Math.max(margin, vh - h - 28)),
      width: w,
    };
  }

  if (mobileLayout || vw < 680) {
    const targetCenterY = rect.top + rect.height / 2;
    const preferTop = targetCenterY > vh * 0.46;
    const aboveTop = rect.top - gap - h;
    const belowTop = rect.top + rect.height + gap;
    let chosenTop: number;
    if (preferTop && aboveTop >= margin) {
      chosenTop = aboveTop;
    } else if (!preferTop && belowTop + h <= vh - margin) {
      chosenTop = belowTop;
    } else if (aboveTop >= margin) {
      chosenTop = aboveTop;
    } else if (belowTop + h <= vh - margin) {
      chosenTop = belowTop;
    } else {
      chosenTop = preferTop ? margin : Math.max(margin, vh - h - 72);
    }
    return {
      left: Math.round(Math.max(margin, (vw - w) / 2)),
      top: Math.round(Math.max(margin, Math.min(vh - h - margin, chosenTop))),
      width: w,
    };
  }

  const clampX = (x: number) => Math.max(margin, Math.min(vw - w - margin, x));
  const clampY = (y: number) => Math.max(margin, Math.min(vh - h - margin, y));

  const candidates = [
    // Right of target (aligned vertically to target center, clamped)
    { left: rect.left + rect.width + gap, top: clampY(rect.top + Math.min(0, rect.height - h) / 2) },
    // Left of target
    { left: rect.left - gap - w, top: clampY(rect.top + Math.min(0, rect.height - h) / 2) },
    // Below target
    { left: clampX(rect.left), top: rect.top + rect.height + gap },
    // Above target
    { left: clampX(rect.left), top: rect.top - gap - h },
  ];

  for (const c of candidates) {
    const inBounds = c.left >= margin && c.left + w <= vw - margin && c.top >= margin && c.top + h <= vh - margin;
    if (inBounds && rectsOverlapArea({ left: c.left, top: c.top, width: w, height: h }, rect) === 0) {
      return { left: Math.round(c.left), top: Math.round(c.top), width: w };
    }
  }

  // Fallback when target is a large modal: pick the viewport corner with least overlap
  // (preferring bottom-right and avoiding covering the modal's top-right close button).
  const modalCloseCorner = {
    left: rect.left + rect.width - 56,
    top: rect.top,
    width: 56,
    height: 56,
  };
  const corners = [
    { left: vw - w - 16, top: vh - h - 16 },
    { left: 16, top: vh - h - 16 },
    { left: 16, top: 16 },
    { left: vw - w - 16, top: 16 },
  ];
  let best = corners[0]!;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of corners) {
    const box = { left: clampX(c.left), top: clampY(c.top), width: w, height: h };
    const score = rectsOverlapArea(box, rect) + rectsOverlapArea(box, modalCloseCorner) * 50;
    if (score < bestScore) {
      bestScore = score;
      best = box;
    }
  }
  return { left: Math.round(best.left), top: Math.round(best.top), width: w };
}

/** One spotlight and placement policy shared by the workspace course and optional phone path. */
export function TutorialCoach({
  currentView, mode, mobileLayout, exiting, clampedStep, totalSteps, goToStep, finishAndClose, offerPhone,
}: {
  currentView: ResolvedStepView;
  mode: "auto" | "replay";
  mobileLayout: boolean;
  exiting: boolean;
  clampedStep: number;
  totalSteps: number;
  goToStep: (index: number) => void;
  finishAndClose: (kind: "complete" | "skip") => void;
  offerPhone?: () => void;
}) {
  const [pulseCount, setPulseCount] = useState(0);
  const [rect, setRect] = useState<TargetRect | null>(null);
  const [cardSize, setCardSize] = useState<{ w: number; h: number }>({ w: 356, h: 256 });
  const layerRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledTargetRef = useRef<HTMLElement | null>(null);

  // Radix modal dialogs (e.g. SettingsFrame / AddDeviceModal) stamp `aria-hidden="true"` on
  // body siblings while open. Keep the top-most interactive tour layer accessible to assistive
  // tech and keyboard navigation while guiding users inside an open dialog.
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer || typeof MutationObserver === "undefined") return;
    const clearHidden = () => {
      if (layer.getAttribute("aria-hidden") === "true") layer.removeAttribute("aria-hidden");
      if (layer.hasAttribute("inert")) layer.removeAttribute("inert");
    };
    clearHidden();
    const mo = new MutationObserver(clearHidden);
    mo.observe(layer, { attributes: true, attributeFilter: ["aria-hidden", "inert"] });
    return () => mo.disconnect();
  }, []);
  // Measure active target bounding box, scroll instantly into view once per target, and observe target resizes.
  const measureActiveTarget = useCallback(() => {
    const el = queryVisibleTarget(currentView.selectors);
    if (!el) {
      setRect(null);
      return null;
    }
    if (lastScrolledTargetRef.current !== el) {
      lastScrolledTargetRef.current = el;
      const raw = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const scrollParent = el.closest(".sf-main, .v3-block-body, .mp-scroll, .pk-dialog") as HTMLElement | null;
      const clipBox = scrollParent?.getBoundingClientRect();
      const clipped =
        raw.top < 12 ||
        raw.bottom > vh - 12 ||
        raw.left < 0 ||
        raw.right > vw ||
        (clipBox ? raw.top < clipBox.top + 8 || raw.bottom > clipBox.bottom - 8 : false);
      if (clipped) {
        el.scrollIntoView({ behavior: "instant" as ScrollBehavior, block: "center", inline: "nearest" });
      }
    }
    const r = el.getBoundingClientRect();
    const pad = currentView.pad ?? 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let rawLeft = r.left;
    let rawTop = r.top;
    let rawRight = r.right;
    let rawBottom = r.bottom;
    if (currentView.unionSelectors && currentView.unionSelectors.length > 0) {
      for (const uSel of currentView.unionSelectors) {
        const uEl = queryVisibleTarget([uSel]);
        if (!uEl) continue;
        const ur = uEl.getBoundingClientRect();
        rawLeft = Math.min(rawLeft, ur.left);
        rawTop = Math.min(rawTop, ur.top);
        rawRight = Math.max(rawRight, ur.right);
        rawBottom = Math.max(rawBottom, ur.bottom);
      }
    }
    const left = Math.max(2, Math.floor(rawLeft - pad));
    const top = Math.max(2, Math.floor(rawTop - pad));
    const right = Math.min(vw - 2, Math.ceil(rawRight + pad));
    const bottom = Math.min(vh - 2, Math.ceil(rawBottom + pad));
    const next: TargetRect = {
      left,
      top,
      width: Math.max(20, right - left),
      height: Math.max(20, bottom - top),
    };
    setRect((prev) =>
      prev &&
      Math.abs(prev.left - next.left) < 1 &&
      Math.abs(prev.top - next.top) < 1 &&
      Math.abs(prev.width - next.width) < 1 &&
      Math.abs(prev.height - next.height) < 1
        ? prev
        : next,
    );
    return el;
  }, [currentView.pad, currentView.selectors, currentView.unionSelectors]);

  useLayoutEffect(() => {
    const activeEl = measureActiveTarget();
    let rafId = 0;
    const onTrack = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measureActiveTarget();
      });
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onTrack) : null;
    if (ro && activeEl) ro.observe(activeEl);
    const t1 = window.setTimeout(measureActiveTarget, 60);
    const t2 = window.setTimeout(measureActiveTarget, 180);
    const poll = window.setInterval(measureActiveTarget, 220);
    window.addEventListener("resize", onTrack);
    window.addEventListener("scroll", onTrack, true);
    return () => {
      ro?.disconnect();
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearInterval(poll);
      window.removeEventListener("resize", onTrack);
      window.removeEventListener("scroll", onTrack, true);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [measureActiveTarget, currentView.id]);

  // Keep actual rendered card size up to date so placement never clips or overlaps.
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.ceil(el.offsetWidth);
      const h = Math.ceil(el.offsetHeight);
      if (w > 40 && h > 40) {
        setCardSize((prev) => (Math.abs(prev.w - w) < 2 && Math.abs(prev.h - h) < 2 ? prev : { w, h }));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentView.id]);

  // Keep keyboard focus strictly contained within the active tour card and its unique
  // highlighted target so `Tab` never penetrates behind the 4-panel scrim into covered controls.
  useEffect(() => {
    const cardEl = cardRef.current;
    if (!cardEl || typeof document === "undefined") return;
    const targetEl = queryVisibleTarget(currentView.selectors);
    const active = document.activeElement as HTMLElement | null;
    const insideAllowed =
      Boolean(active && cardEl.contains(active)) ||
      Boolean(active && targetEl && targetEl.contains(active));
    if (!insideAllowed) {
      cardEl.focus({ preventScroll: true });
    }
  }, [currentView.id, currentView.selectors]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const allowed = collectAllowedTourFocusables(cardRef.current, currentView);
      if (allowed.length === 0) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const idx = active ? allowed.indexOf(active) : -1;
      e.preventDefault();
      if (idx < 0) {
        (e.shiftKey ? allowed[allowed.length - 1] : allowed[0])?.focus();
        return;
      }
      const nextIdx = e.shiftKey ? (idx - 1 + allowed.length) % allowed.length : (idx + 1) % allowed.length;
      allowed[nextIdx]?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [currentView]);

  const cardPos = computeCardPlacement(rect, cardSize.w || 356, cardSize.h || 256, mobileLayout);
  const StepIcon = currentView.icon;
  const isLastStep = clampedStep >= totalSteps - 1;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  const pulseSpotlight = () => setPulseCount((c) => c + 1);

  const content = (
    <div
      ref={layerRef}
      className={`tour-layer${exiting ? " is-exiting" : ""}`}
      data-tour-ui="true"
      role="region"
      aria-label="Atmamis 实景新手引导"
      data-tour-step={currentView.id}
    >
      {/* 4-panel dim scrim around the live spotlight hole so the REAL app control inside the hole is 100% clickable */}
      {rect ? (
        <>
          <div
            className="tour-scrim-pane"
            style={{ left: 0, top: 0, width: "100vw", height: Math.max(0, rect.top) }}
            onClick={pulseSpotlight}
          />
          <div
            className="tour-scrim-pane"
            style={{
              left: 0,
              top: rect.top + rect.height,
              width: "100vw",
              height: Math.max(0, vh - (rect.top + rect.height)),
            }}
            onClick={pulseSpotlight}
          />
          <div
            className="tour-scrim-pane"
            style={{ left: 0, top: rect.top, width: Math.max(0, rect.left), height: rect.height }}
            onClick={pulseSpotlight}
          />
          <div
            className="tour-scrim-pane"
            style={{
              left: rect.left + rect.width,
              top: rect.top,
              width: Math.max(0, vw - (rect.left + rect.width)),
              height: rect.height,
            }}
            onClick={pulseSpotlight}
          />
          <div
            key={`ring-${currentView.id}-${pulseCount}`}
            className="tour-spotlight-ring"
            style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
          />
        </>
      ) : (
        <div className="tour-scrim-pane" style={{ inset: 0 }} onClick={pulseSpotlight} />
      )}

      {/* Floating real-UI coachmark card */}
      <div
        ref={cardRef}
        className="tour-card"
        data-tour-ui="true"
        role="dialog"
        aria-modal="false"
        aria-label={currentView.title}
        tabIndex={-1}
        style={{ left: cardPos.left, top: cardPos.top, width: cardPos.width, maxHeight: "calc(100dvh - 24px)", overflowY: "auto" }}
      >
        <div className="tour-card-top">
          <span className="tour-step-pill">
            <StepIcon size={12} />
            <span className="num">
              {clampedStep + 1} / {totalSteps}
            </span>
            <span>·</span>
            <span>{currentView.badge}</span>
          </span>
          <button
            type="button"
            className="tour-exit-btn"
            aria-label={mode === "replay" ? "退出引导" : "跳过引导"}
            onClick={() => finishAndClose(mode === "replay" ? "complete" : "skip")}
          >
            <span>{mode === "replay" ? "退出" : "跳过"}</span>
            <X size={13} />
          </button>
        </div>

        <h3 className="tour-card-title">{currentView.title}</h3>
        <p className="tour-card-body">{currentView.body}</p>

        {currentView.points && currentView.points.length > 0 ? (
          <ul className="tour-card-points">
            {currentView.points.map((pt) => (
              <li key={pt}>
                <Check size={12} className="tour-point-ic" />
                <span>{pt}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <div className={`tour-action-pill${currentView.triggered ? " is-done" : ""}`}>
          {currentView.triggered ? <CheckCircle2 size={13} /> : <Compass size={13} />}
          <span>{currentView.actionHint}</span>
        </div>

        {offerPhone && (
          <PocketButton size="sm" variant="soft" onClick={offerPhone} data-testid="tour-explore-phone">
            <Smartphone size={14} />看看它的手机
          </PocketButton>
        )}
        <div className="tour-progress-dots" role="group" aria-label="引导步骤进度">
          {Array.from({ length: totalSteps }, (_, idx) => (
            <button
              key={idx}
              type="button"
              className={`tour-dot${idx === clampedStep ? " is-cur" : idx < clampedStep ? " is-past" : ""}`}
              title={`跳到第 ${idx + 1} 步`}
              onClick={() => goToStep(idx)}
            />
          ))}
        </div>

        <div className="tour-card-foot">
          <div className="tour-foot-left">
            {clampedStep > 0 ? (
              <PocketButton size="sm" variant="ghost" onClick={() => goToStep(clampedStep - 1)}>
                <ArrowLeft size={13} />
                <span>上一步</span>
              </PocketButton>
            ) : null}
          </div>
          <div className="tour-foot-right">
            {currentView.assistAction ? (
              <PocketButton size="sm" variant="soft" onClick={currentView.assistAction.run}>
                <span>{currentView.assistAction.label}</span>
              </PocketButton>
            ) : null}
            {isLastStep ? (
              <PocketButton size="sm" variant="primary" onClick={() => finishAndClose("complete")}>
                <Check size={13} />
                <span>完成引导</span>
              </PocketButton>
            ) : (
              <PocketButton
                size="sm"
                variant={currentView.assistAction ? "ghost" : "primary"}
                onClick={() => goToStep(clampedStep + 1)}
              >
                <span>下一步</span>
                <ArrowRight size={13} />
              </PocketButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
