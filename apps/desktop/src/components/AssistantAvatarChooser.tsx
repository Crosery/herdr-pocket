import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetUrl } from "../lib/bridge";
import {
  ASSISTANT_AVATAR_OPTIONS,
  COMPANION_EXPRESSIONS,
  COMPANION_EXPRESSION_LABELS,
  assistantAvatarStore,
  getAssistantAvatarOption,
  resolveAssistantAvatarAsset,
  resolveAssistantMotionAsset,
  setAssistantAvatarId,
  type CompanionExpression,
} from "../lib/assistantAvatarStore";

import { computeAvatarTrayBounds } from "../lib/popoverLayout";
export { computeAvatarTrayBounds };

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = (ev?: MediaQueryListEvent) => {
      setReduced(typeof ev?.matches === "boolean" ? ev.matches : mq.matches);
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    const legacy = mq as MediaQueryList & {
      addListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
      removeListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
    };
    legacy.addListener?.(sync);
    return () => legacy.removeListener?.(sync);
  }, []);
  return reduced;
}

/**
 * Centered Big-Head Companion Portrait + Rolling-Out Avatar Reel Chooser.
 * Clicking the big-head portrait smoothly rolls out all companion personas horizontally
 * from the center with staggered spring rotation so users can switch looks live.
 */
export const AssistantAvatarChooser = memo(function AssistantAvatarChooser({
  variant,
  assistantName,
  busy = false,
  expression,
  driverLabel,
  greetingBubble,
}: {
  variant: "header" | "welcome";
  assistantName: string;
  busy?: boolean;
  expression?: CompanionExpression;
  driverLabel?: string | null;
  greetingBubble?: string;
}) {
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const customMotionPacks = assistantAvatarStore.use((s) => s.customMotionPacks);
  const current = getAssistantAvatarOption(avatarId);
  const [open, setOpen] = useState(false);
  const [previewExpr, setPreviewExpr] = useState<CompanionExpression | null>(null);
  const [trayBounds, setTrayBounds] = useState<{ maxWidth: number; shiftX: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLButtonElement>(null);
  const reelRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const effectiveExpression: CompanionExpression =
    previewExpr ?? expression ?? (busy ? "thinking" : "idle");
  const currentSrc = assetUrl(
    resolveAssistantAvatarAsset(avatarId, busy || effectiveExpression === "thinking"),
  );
  const rawMotionPath = resolveAssistantMotionAsset(avatarId, effectiveExpression);
  const hasMotionPack = Boolean(current.motionPack || customMotionPacks[current.id]);
  const motionSrc = rawMotionPath
    ? /^(?:https?:|blob:)/i.test(rawMotionPath)
      ? rawMotionPath
      : assetUrl(rawMotionPath)
    : null;
  const reducedMotion = usePrefersReducedMotion();
  const playMotion = Boolean(motionSrc && !reducedMotion);

  // Pause/resume motion video cleanly when tab hides or window blurs to keep idle GPU at 0%.
  useEffect(() => {
    if (!playMotion) return;
    const syncPlayback = () => {
      const v = videoRef.current;
      if (!v) return;
      const focused =
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.documentElement.dataset.appFocused !== "false";
      if (focused) {
        void v.play().catch(() => {});
      } else {
        v.pause();
      }
    };
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    window.addEventListener("focus", syncPlayback);
    window.addEventListener("blur", syncPlayback);
    return () => {
      document.removeEventListener("visibilitychange", syncPlayback);
      window.removeEventListener("focus", syncPlayback);
      window.removeEventListener("blur", syncPlayback);
    };
  }, [motionSrc, playMotion]);

  useEffect(() => {
    if (!open) setPreviewExpr(null);
  }, [open]);

  const playPop = useCallback(() => {
    if (reducedMotion || prefersReducedMotion()) return;
    portraitRef.current?.animate?.(
      [
        { transform: "scale(0.84) rotate(-8deg)" },
        { transform: "scale(1.08) rotate(3deg)" },
        { transform: "scale(1) rotate(0deg)" },
      ],
      { duration: 420, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }, [reducedMotion]);

  const syncTrayBounds = useCallback(() => {
    if (typeof window === "undefined") return;
    const anchor = wrapRef.current;
    if (!anchor) return;
    const container =
      anchor.closest<HTMLElement>(".asst-dot-stage, .asst-chat, .v3-pane-body, main") ?? anchor.parentElement;
    const anchorRect = anchor.getBoundingClientRect();
    const containerRect = container?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth };
    const naturalWidth = reelRef.current?.scrollWidth || 444;
    setTrayBounds(computeAvatarTrayBounds(anchorRect, containerRect, window.innerWidth, naturalWidth));
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setTrayBounds(null);
      return;
    }
    syncTrayBounds();
    window.addEventListener("resize", syncTrayBounds);
    return () => window.removeEventListener("resize", syncTrayBounds);
  }, [open, syncTrayBounds]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleToggle = () => {
    playPop();
    setOpen((v) => !v);
  };

  const handlePick = (nextId: string) => {
    setAssistantAvatarId(nextId);
    setOpen(false);
    playPop();
  };

  const displayName = current.id === "xiaoyang" ? assistantName : current.label;
  const centerIdx = (ASSISTANT_AVATAR_OPTIONS.length - 1) / 2;

  return (
    <div
      ref={wrapRef}
      className={`asst-avatar-stage is-${variant} is-expr-${effectiveExpression}${open ? " is-open" : ""}${busy ? " is-thinking" : ""}${playMotion ? " has-motion" : ""}`}
      data-expression={effectiveExpression}
      data-testid={variant === "welcome" ? "assistant-avatar-welcome" : "assistant-avatar-header"}
    >
      {variant === "welcome" && greetingBubble ? (
        <span className="asst-dot-speech-bubble">{greetingBubble}</span>
      ) : null}

      <button
        ref={portraitRef}
        type="button"
        className={variant === "welcome" ? "asst-dot-welcome-mascot is-bighead" : `asst-dot-mascot-anchor is-bighead${busy ? " is-thinking" : ""}`}
        aria-expanded={open}
        aria-haspopup="listbox"
        data-testid="assistant-avatar-trigger"
        title={`点击切换${displayName}形象（共 ${ASSISTANT_AVATAR_OPTIONS.length} 款头像 · 当前状态：${COMPANION_EXPRESSION_LABELS[effectiveExpression]}）`}
        onClick={handleToggle}
      >
        <span className={variant === "welcome" ? "asst-dot-welcome-aura" : "asst-dot-mascot-halo"} aria-hidden="true" />
        <span className="asst-bighead-frame">
          <img
            src={currentSrc}
            alt={displayName}
            className="asst-bighead-img"
            width={variant === "welcome" ? 104 : 58}
            height={variant === "welcome" ? 104 : 58}
          />
          {playMotion && motionSrc ? (
            <video
              ref={videoRef}
              key={motionSrc}
              src={motionSrc}
              poster={currentSrc}
              className="asst-bighead-video"
              autoPlay
              loop
              muted
              playsInline
              preload="auto"
              aria-hidden="true"
            />
          ) : null}
        </span>
        {variant === "header" ? (
          <span className="asst-dot-name-pill">
            <span>{displayName}</span>
            {effectiveExpression !== "idle" ? (
              <span className={`asst-expr-mood-tag is-${effectiveExpression}`}>
                {COMPANION_EXPRESSION_LABELS[effectiveExpression]}
              </span>
            ) : null}
            {driverLabel ? <span className="asst-dot-driver-chip truncate">{driverLabel}</span> : null}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          ref={reelRef}
          className="asst-avatar-reel-pop"
          style={
            trayBounds
              ? {
                  maxWidth: `${trayBounds.maxWidth}px`,
                  ["--reel-shift-x" as string]: `${trayBounds.shiftX}px`,
                }
              : undefined
          }
        >
          <div
            className="asst-avatar-reel"
            role="listbox"
            aria-label="选择助理形象"
            data-testid="assistant-avatar-reel"
          >
            {ASSISTANT_AVATAR_OPTIONS.map((opt, idx) => {
              const active = opt.id === current.id;
              const offset = idx - centerIdx;
              const dist = Math.abs(offset);
              const rollX = Math.round(-offset * 38);
              const rollDeg = Math.round(-offset * 28);
              const optHasMotion = Boolean(opt.motionPack || customMotionPacks[opt.id]);
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-avatar-id={opt.id}
                  className={`asst-avatar-reel-item${active ? " is-active" : ""}`}
                  style={{
                    ["--reel-x" as string]: `${rollX}px`,
                    ["--reel-rot" as string]: `${rollDeg}deg`,
                    ["--reel-delay" as string]: `${Math.round(dist * 34)}ms`,
                  }}
                  title={`${opt.label} · ${opt.tagline}`}
                  onClick={() => handlePick(opt.id)}
                >
                  <span className="asst-avatar-reel-ring">
                    <img
                      src={assetUrl(opt.asset)}
                      alt={opt.label}
                      width={46}
                      height={46}
                      className="asst-avatar-reel-img"
                    />
                    {optHasMotion ? <span className="asst-avatar-motion-dot" aria-hidden="true" /> : null}
                  </span>
                  <span className="asst-avatar-reel-label">{opt.label}</span>
                </button>
              );
            })}
          </div>
          {hasMotionPack ? (
            <div className="asst-avatar-expr-bar" role="group" aria-label="预览表情动画">
              <span className="asst-avatar-expr-hint">动态表情</span>
              {COMPANION_EXPRESSIONS.slice(0, 4).map((expr) => (
                <button
                  key={expr}
                  type="button"
                  className={`asst-avatar-expr-pill${effectiveExpression === expr ? " is-active" : ""}`}
                  onClick={() => setPreviewExpr((cur) => (cur === expr ? null : expr))}
                >
                  {COMPANION_EXPRESSION_LABELS[expr]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
