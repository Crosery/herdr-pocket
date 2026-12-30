import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { AlertTriangle, ArrowRight, Check, HelpCircle, ShieldAlert, X } from "lucide-react";
import {
  ATTENTION_CATEGORY_META,
  attentionStore,
  dismissAttentionPeek,
  isAttentionItemLiveForAgent,
  jumpToAttentionAgent,
  type AttentionCategory,
} from "../lib/attentionCenter";
import {
  computeDropletPlacement,
  DROPLET_SAFE_RIGHT_INSET_PX,
  formatDropletSingleLine,
  type DropletPlacementResult,
  type DropletRectLike,
} from "../lib/dropletPlacement";
import { findAgent, settingsStore } from "../lib/store";
import { shellStore } from "../shell/shellStore";
import { XiaoyangOrb } from "./MascotAndVendor";

const MASCOT_ANCHOR_SELECTOR = '[data-anchor="asst-dot-mascot-anchor"]';
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function readMascotAnchorRect(): DropletRectLike | null {
  if (typeof document === "undefined") return null;
  const el = document.querySelector<HTMLElement>(MASCOT_ANCHOR_SELECTOR);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0
    ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    : null;
}

function CategoryIcon({ category }: { category: AttentionCategory }) {
  switch (category) {
    case "approval":
      return <ShieldAlert size={11} />;
    case "question":
      return <HelpCircle size={11} />;
    case "error":
      return <AlertTriangle size={11} />;
    case "completed":
      return <Check size={11} />;
  }
}

export function PocketDroplet() {
  const notifications = settingsStore.use((s) => s.notifications);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const peek = attentionStore.use((s) => s.peek);
  const items = attentionStore.use((s) => s.items);
  attentionStore.use((s) => s.dismissSeq);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const isAssistantStage = workbenchMode === "assistant";
  const measurePlacement = useCallback((): DropletPlacementResult => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const dropRect = wrapRef.current?.getBoundingClientRect();
    return computeDropletPlacement({
      viewportW: vw,
      viewportH: vh,
      dropletW: dropRect && dropRect.width > 0 ? dropRect.width : undefined,
      dropletH: dropRect && dropRect.height > 0 ? dropRect.height : undefined,
      mascotAnchorRect: readMascotAnchorRect(),
      isAssistantStage,
    });
  }, [isAssistantStage]);

  const [placement, setPlacement] = useState<DropletPlacementResult>(() =>
    computeDropletPlacement({
      viewportW: typeof window !== "undefined" ? window.innerWidth : 1280,
      viewportH: typeof window !== "undefined" ? window.innerHeight : 800,
      isAssistantStage,
    }),
  );

  const peekAgent = peek ? findAgent(peek.agentKey) : undefined;
  const visible = Boolean(notifications && peek && isAttentionItemLiveForAgent(peek, peekAgent));

  useIsomorphicLayoutEffect(() => {
    if (!visible) return;
    let rafId: number | null = null;
    const sync = () => {
      const next = measurePlacement();
      setPlacement((prev) =>
        prev.anchor === next.anchor &&
        prev.top === next.top &&
        prev.left === next.left &&
        prev.right === next.right &&
        prev.maxWidth === next.maxWidth
          ? prev
          : next,
      );
    };
    const schedule = () => {
      if (typeof requestAnimationFrame !== "function") {
        sync();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    };
    sync();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", schedule);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      const anchorEl = document.querySelector<HTMLElement>(MASCOT_ANCHOR_SELECTOR);
      if (anchorEl) ro.observe(anchorEl);
      if (wrapRef.current) ro.observe(wrapRef.current);
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
    };
  }, [visible, measurePlacement, peek?.id]);

  if (!visible || !peek) return null;

  let totalCount = 0;
  for (const item of items) {
    const agent = findAgent(item.agentKey);
    if (!isAttentionItemLiveForAgent(item, agent)) continue;
    totalCount += 1;
  }

  const meta = ATTENTION_CATEGORY_META[peek.category];
  const mascotMood = peek.category === "completed" ? "idle" : "waiting";
  const isCornerRight = placement.anchor === "top-right";
  const copy = formatDropletSingleLine({
    deviceLabel: peek.deviceLabel,
    title: peek.title,
    subtitle: peek.subtitle,
    compactCorner: isCornerRight,
  });
  const wrapStyle: CSSProperties = isCornerRight
    ? {
        top: placement.top,
        right: placement.right ?? DROPLET_SAFE_RIGHT_INSET_PX,
        left: "auto",
        transform: "none",
        maxWidth: placement.maxWidth,
      }
    : {
        top: placement.top,
        maxWidth: placement.maxWidth,
      };

  return (
    <div
      ref={wrapRef}
      className={`v3-droplet-wrap${isCornerRight ? " is-corner-right" : ""}`}
      data-testid="pocket-droplet"
      data-placement={placement.anchor}
      style={wrapStyle}
      role="status"
      aria-live="polite"
    >
      <div className={`v3-droplet is-${peek.category}${isCornerRight ? " is-compact-corner" : ""}`}>
        <XiaoyangOrb mood={mascotMood} size={22} />
        <button
          type="button"
          className="v3-droplet-main"
          onClick={() => jumpToAttentionAgent(peek.agentKey, peek)}
        >
          <span className={`v3-droplet-tag is-${peek.category}`}>
            <CategoryIcon category={peek.category} />
            <span>{meta.label}</span>
          </span>
          <span className="v3-droplet-title truncate" title={peek.deviceId}>
            {copy.titleText}
          </span>
          {copy.subtitleText ? (
            <span className="v3-droplet-sub truncate">{copy.subtitleText}</span>
          ) : null}
          {totalCount > 1 ? <span className="v3-droplet-count">+{totalCount - 1}</span> : null}
          <ArrowRight size={12} />
        </button>
        <button
          type="button"
          className="v3-droplet-close"
          aria-label="关闭提醒胶囊"
          onClick={() => dismissAttentionPeek(peek)}
        >
          <X size={12} />
        </button>
      </div>
    </div>
  );
}
