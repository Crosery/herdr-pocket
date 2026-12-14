import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetUrl } from "../lib/bridge";
import {
  COMPANION_MOOD_META,
  XIAOYANG_STYLE_OPTIONS,
  assistantAvatarStore,
  moodToCompanionExpression,
  resolveAssistantMotionAsset,
  resolveUnifiedXiaoyangStyle,
  resolveXiaoyangMoodAsset,
  setAssistantAvatarId,
  type CompanionExpression,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import { XiaoyangLivingSvg } from "./XiaoyangLivingSvg";

import { computeAvatarTrayBounds } from "../lib/popoverLayout";
export { computeAvatarTrayBounds };

/** Core interactive mood states showcased inside the single-character Xiaoyang reel. */
const REEL_MOODS: readonly CompanionMood[] = [
  "greeting",
  "happy",
  "curious",
  "listening",
  "thinking",
  "searching",
  "coding",
  "schedule",
  "alert",
] as const;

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

function expressionToDefaultMood(expr?: CompanionExpression, busy = false): CompanionMood {
  if (expr === "thinking" || busy) return "thinking";
  if (expr === "happy") return "happy";
  if (expr === "listening") return "listening";
  if (expr === "alert") return "alert";
  return "idle";
}

/**
 * Unified Single-Character Dynamic Xiaoyang Portrait + Live Emotion Reel.
 *
 * One cohesive character ("小羊") whose expression and action posture respond dynamically
 * to live conversation messages (zero-compute lexical emotion matching). Clicking opens a
 * clean reel of Xiaoyang's live expression states plus a style toggle between procedural
 * living vector motion (zero video-decoder overhead) and monochrome manga ink illustrations.
 */
export const AssistantAvatarChooser = memo(function AssistantAvatarChooser({
  variant,
  assistantName,
  busy = false,
  expression,
  mood,
  driverLabel,
  greetingBubble,
}: {
  variant: "header" | "welcome";
  assistantName: string;
  busy?: boolean;
  expression?: CompanionExpression;
  mood?: CompanionMood;
  driverLabel?: string | null;
  greetingBubble?: string;
}) {
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const customMotionPacks = assistantAvatarStore.use((s) => s.customMotionPacks);
  const styleId = resolveUnifiedXiaoyangStyle(avatarId);

  const [open, setOpen] = useState(false);
  const [previewMood, setPreviewMood] = useState<CompanionMood | null>(null);
  const [trayBounds, setTrayBounds] = useState<{ maxWidth: number; shiftX: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLButtonElement>(null);
  const reelRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const autoMood: CompanionMood = mood ?? expressionToDefaultMood(expression, busy);
  const effectiveMood: CompanionMood = previewMood ?? autoMood;
  const effectiveExpression: CompanionExpression =
    previewMood || mood
      ? moodToCompanionExpression(effectiveMood)
      : (expression ?? moodToCompanionExpression(effectiveMood));
  const moodMeta = COMPANION_MOOD_META[effectiveMood] ?? COMPANION_MOOD_META.idle;

  // Cohesive monochrome ink pose matching the live message mood
  const inkSrc = assetUrl(resolveXiaoyangMoodAsset(effectiveMood));

  // Only decode a looping video clip if the user explicitly configured a custom motion clip;
  // default Xiaoyang runs as a zero-decoder procedural SVG spring rig to keep WebView RAM/CPU low.
  const customPackForStyle = customMotionPacks[styleId] ?? customMotionPacks[avatarId];
  const rawCustomMotion = customPackForStyle
    ? resolveAssistantMotionAsset(customPackForStyle === customMotionPacks[styleId] ? styleId : avatarId, effectiveExpression)
    : null;
  const motionSrc = rawCustomMotion
    ? /^(?:https?:|blob:)/i.test(rawCustomMotion)
      ? rawCustomMotion
      : assetUrl(rawCustomMotion)
    : null;

  const reducedMotion = usePrefersReducedMotion();
  const playCustomMotion = Boolean(motionSrc && !reducedMotion);

  // Pause/resume any custom motion video cleanly when tab hides or window blurs to keep idle GPU at 0%.
  useEffect(() => {
    if (!playCustomMotion) return;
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
  }, [motionSrc, playCustomMotion]);

  useEffect(() => {
    if (!open) setPreviewMood(null);
  }, [open]);

  const playPop = useCallback(() => {
    if (reducedMotion || prefersReducedMotion()) return;
    portraitRef.current?.animate?.(
      [
        { transform: "scale(0.88) rotate(-6deg)" },
        { transform: "scale(1.06) rotate(2.5deg)" },
        { transform: "scale(1) rotate(0deg)" },
      ],
      { duration: 380, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }, [reducedMotion]);

  const prevMoodRef = useRef<CompanionMood>(effectiveMood);
  useEffect(() => {
    if (prevMoodRef.current !== effectiveMood) {
      prevMoodRef.current = effectiveMood;
      playPop();
    }
  }, [effectiveMood, playPop]);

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

  const handleStylePick = (nextStyleId: "xiaoyang" | "xiaoyang-ink") => {
    setAssistantAvatarId(nextStyleId);
    playPop();
  };

  const handleMoodPreview = (m: CompanionMood) => {
    setPreviewMood((cur) => (cur === m ? null : m));
    playPop();
  };

  const portraitPx = variant === "welcome" ? 104 : 58;
  const centerIdx = (REEL_MOODS.length - 1) / 2;

  return (
    <div
      ref={wrapRef}
      className={`asst-avatar-stage is-${variant} is-expr-${effectiveExpression} is-mood-${effectiveMood}${open ? " is-open" : ""}${busy ? " is-thinking" : ""}${playCustomMotion ? " has-motion" : ""}`}
      data-expression={effectiveExpression}
      data-mood={effectiveMood}
      data-avatar-style={styleId}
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
        title={`${assistantName} · 当前情绪：${moodMeta.label}（${moodMeta.tagline}，点击查看动态表情与切换风格）`}
        onClick={handleToggle}
      >
        <span className={variant === "welcome" ? "asst-dot-welcome-aura" : "asst-dot-mascot-halo"} aria-hidden="true" />
        <span className="asst-bighead-frame">
          {styleId === "xiaoyang-ink" && !playCustomMotion ? (
            <XiaoyangLivingSvg
              mood={effectiveMood}
              size={portraitPx}
              animated
              reducedMotion={reducedMotion}
              className="asst-bighead-svg"
            />
          ) : (
            <img
              src={inkSrc}
              alt={`${assistantName}（${moodMeta.label}）`}
              className="asst-bighead-img"
              width={portraitPx}
              height={portraitPx}
            />
          )}
          {playCustomMotion && motionSrc ? (
            <video
              ref={videoRef}
              key={motionSrc}
              src={motionSrc}
              poster={inkSrc}
              className="asst-bighead-video"
              autoPlay
              loop
              muted
              playsInline
              preload="metadata"
              aria-hidden="true"
            />
          ) : null}
        </span>
        {variant === "header" ? (
          <span className="asst-dot-name-pill">
            <span>{assistantName}</span>
            {effectiveMood !== "idle" ? (
              <span className={`asst-expr-mood-tag is-${effectiveExpression} is-mood-${effectiveMood}`}>
                {moodMeta.label}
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
          <div className="asst-avatar-style-bar" role="group" aria-label="小羊表现风格">
            <span className="asst-avatar-style-title">
              {assistantName} · {previewMood ? `预览「${moodMeta.label}」` : `自动感知（${moodMeta.label}）`}
            </span>
            <div className="asst-avatar-style-seg">
              {XIAOYANG_STYLE_OPTIONS.map((st) => {
                const active = st.id === styleId;
                return (
                  <button
                    key={st.id}
                    type="button"
                    data-style-id={st.id}
                    aria-pressed={active}
                    className={`asst-avatar-expr-pill${active ? " is-active" : ""}`}
                    title={st.tagline}
                    onClick={() => handleStylePick(st.id)}
                  >
                    {st.label}
                  </button>
                );
              })}
              {previewMood ? (
                <button
                  type="button"
                  className="asst-avatar-expr-pill"
                  onClick={() => setPreviewMood(null)}
                >
                  恢复自动
                </button>
              ) : null}
            </div>
          </div>

          <div
            className="asst-avatar-reel"
            role="listbox"
            aria-label="小羊动态表情与动作状态"
            data-testid="assistant-avatar-reel"
          >
            {REEL_MOODS.map((m, idx) => {
              const meta = COMPANION_MOOD_META[m];
              const active = effectiveMood === m;
              const offset = idx - centerIdx;
              const dist = Math.abs(offset);
              const rollX = Math.round(-offset * 34);
              const rollDeg = Math.round(-offset * 22);
              return (
                <button
                  key={m}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-mood-id={m}
                  className={`asst-avatar-reel-item${active ? " is-active" : ""}`}
                  style={{
                    ["--reel-x" as string]: `${rollX}px`,
                    ["--reel-rot" as string]: `${rollDeg}deg`,
                    ["--reel-delay" as string]: `${Math.round(dist * 28)}ms`,
                  }}
                  title={`${meta.label} · ${meta.tagline}`}
                  onClick={() => handleMoodPreview(m)}
                >
                  <span className="asst-avatar-reel-ring">
                    {styleId === "xiaoyang-ink" ? (
                      <XiaoyangLivingSvg mood={m} size={46} animated={false} reducedMotion />
                    ) : (
                      <img
                        src={assetUrl(meta.inkAsset)}
                        alt={meta.label}
                        width={46}
                        height={46}
                        className="asst-avatar-reel-img"
                      />
                    )}
                  </span>
                  <span className="asst-avatar-reel-label">{meta.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
});
