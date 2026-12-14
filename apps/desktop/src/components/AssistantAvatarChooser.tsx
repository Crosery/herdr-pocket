import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetUrl } from "../lib/bridge";
import {
  ASSISTANT_AVATAR_OPTIONS,
  assistantAvatarStore,
  getAssistantAvatarOption,
  resolveAssistantAvatarAsset,
  setAssistantAvatarId,
} from "../lib/assistantAvatarStore";

import { computeAvatarTrayBounds } from "../lib/popoverLayout";
export { computeAvatarTrayBounds };

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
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
  driverLabel,
  greetingBubble,
}: {
  variant: "header" | "welcome";
  assistantName: string;
  busy?: boolean;
  driverLabel?: string | null;
  greetingBubble?: string;
}) {
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const current = getAssistantAvatarOption(avatarId);
  const currentSrc = assetUrl(resolveAssistantAvatarAsset(avatarId, busy));
  const [open, setOpen] = useState(false);
  const [trayBounds, setTrayBounds] = useState<{ maxWidth: number; shiftX: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLButtonElement>(null);
  const reelRef = useRef<HTMLDivElement>(null);

  const playPop = useCallback(() => {
    if (prefersReducedMotion()) return;
    portraitRef.current?.animate?.(
      [
        { transform: "scale(0.84) rotate(-8deg)" },
        { transform: "scale(1.08) rotate(3deg)" },
        { transform: "scale(1) rotate(0deg)" },
      ],
      { duration: 420, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }, []);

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
      className={`asst-avatar-stage is-${variant}${open ? " is-open" : ""}${busy ? " is-thinking" : ""}`}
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
        title={`点击切换${displayName}形象（共 ${ASSISTANT_AVATAR_OPTIONS.length} 款大头头像）`}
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
        </span>
        {variant === "header" ? (
          <span className="asst-dot-name-pill">
            <span>{displayName}</span>
            {driverLabel ? <span className="asst-dot-driver-chip truncate">{driverLabel}</span> : null}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          ref={reelRef}
          className="asst-avatar-reel"
          role="listbox"
          aria-label="选择助理形象"
          data-testid="assistant-avatar-reel"
          style={
            trayBounds
              ? {
                  maxWidth: `${trayBounds.maxWidth}px`,
                  ["--reel-shift-x" as string]: `${trayBounds.shiftX}px`,
                }
              : undefined
          }
        >
          {ASSISTANT_AVATAR_OPTIONS.map((opt, idx) => {
            const active = opt.id === current.id;
            const offset = idx - centerIdx;
            const dist = Math.abs(offset);
            const rollX = Math.round(-offset * 38);
            const rollDeg = Math.round(-offset * 28);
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
                </span>
                <span className="asst-avatar-reel-label">{opt.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});
