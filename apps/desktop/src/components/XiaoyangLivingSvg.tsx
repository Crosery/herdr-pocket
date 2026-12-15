import { memo, useEffect, useId, useRef, useState } from "react";
import type { CompanionMood } from "../lib/assistantAvatarStore";
import {
  XIAOYANG_MOOD_PRESETS,
  createXiaoyangRig,
  evaluateXiaoyangFrame,
  impulseXiaoyangMoodShift,
  type XiaoyangFramePose,
} from "../lib/xiaoyangMotionEngine";

// Pause dynamic companion motion ONLY when the window is genuinely hidden/minimized,
// explicit low-power/calm mode is active, or OS prefers-reduced-motion is enabled.
// Never freeze visible avatars merely because the user read the screen for 45s (`data-user-idle`)
// or clicked an adjacent window while keeping Herdr Pocket visible (`data-blurred` / `data-window-idle`).
const PAUSE_ROOT_ATTRS = [
  "data-idle",
  "data-calm",
  "data-window-hidden",
] as const;

export function isMotionPausedInEnvironment(reducedMotion: boolean): boolean {
  if (reducedMotion) return true;
  if (typeof document === "undefined") return true;
  if (document.visibilityState !== "visible") return true;
  const root = document.documentElement;
  for (const attr of PAUSE_ROOT_ATTRS) {
    const val = root.getAttribute(attr);
    if (val !== null && val !== "0" && val !== "false") return true;
  }
  return false;
}

/**
 * React hook mirroring XiaoyangLivingSvg's exact pause conditions (prefers-reduced-motion,
 * genuinely hidden/minimized window, or explicit low-power `data-calm`) so animated avatars
 * stay smoothly alive while visible on screen and suspend cleanly when hidden or in low-power mode.
 */
export function useEnvironmentMotionPaused(reducedMotion: boolean): boolean {
  const [paused, setPaused] = useState<boolean>(() =>
    typeof window === "undefined" ? reducedMotion : isMotionPausedInEnvironment(reducedMotion),
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      setPaused(reducedMotion);
      return;
    }
    const sync = () => {
      setPaused(isMotionPausedInEnvironment(reducedMotion));
    };
    sync();
    const obs =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(sync)
        : null;
    obs?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [...PAUSE_ROOT_ATTRS],
    });
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("pointerdown", sync, { passive: true, capture: true });
    return () => {
      obs?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("pointerdown", sync, { capture: true });
    };
  }, [reducedMotion]);

  return paused;
}

function applyPoseToRefs(
  pose: XiaoyangFramePose,
  refs: {
    head: SVGGElement | null;
    wool: SVGGElement | null;
    earL: SVGGElement | null;
    earR: SVGGElement | null;
    gaze: SVGGElement | null;
    blink: SVGGElement | null;
    ornament: SVGGElement | null;
  },
): void {
  refs.head?.setAttribute(
    "transform",
    `translate(0 ${pose.headTranslateY.toFixed(2)}) rotate(${pose.headRotateDeg.toFixed(2)} 32 34)`,
  );
  refs.wool?.setAttribute(
    "transform",
    `translate(32 24) scale(${pose.woolScaleX.toFixed(3)} ${pose.woolScaleY.toFixed(3)}) translate(-32 -24)`,
  );
  refs.earL?.setAttribute("transform", `rotate(${pose.earLRotateDeg.toFixed(2)} 15 31)`);
  refs.earR?.setAttribute("transform", `rotate(${pose.earRRotateDeg.toFixed(2)} 49 31)`);
  refs.gaze?.setAttribute(
    "transform",
    `translate(${pose.eyeOffsetX.toFixed(2)} ${pose.eyeOffsetY.toFixed(2)})`,
  );
  refs.blink?.setAttribute(
    "transform",
    `translate(32 35.5) scale(${pose.eyeScaleX.toFixed(3)} ${(pose.eyeScaleY * pose.blinkScaleY).toFixed(3)}) translate(-32 -35.5)`,
  );
  refs.ornament?.setAttribute(
    "transform",
    `translate(0 ${pose.ornamentTranslateY.toFixed(2)}) rotate(${pose.ornamentRotateDeg.toFixed(2)} 52 13)`,
  );
}

/**
 * 100% original monochrome manga-ink living Xiaoyang procedural SVG character.
 * Driven by a 120 Hz semi-implicit Euler spring rig + Rodrigues spherical eye gaze
 * + asymmetric natural blinking — zero video decoder overhead, zero per-frame React re-renders,
 * and automatic suspend on hidden/blurred/idle/reduced-motion states.
 */
export const XiaoyangLivingSvg = memo(function XiaoyangLivingSvg({
  mood,
  size = 58,
  animated = true,
  reducedMotion = false,
  variant = "portrait",
  className = "",
}: {
  mood: CompanionMood;
  size?: number;
  animated?: boolean;
  reducedMotion?: boolean;
  variant?: "portrait" | "mini";
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const headRef = useRef<SVGGElement>(null);
  const woolRef = useRef<SVGGElement>(null);
  const earLRef = useRef<SVGGElement>(null);
  const earRRef = useRef<SVGGElement>(null);
  const gazeRef = useRef<SVGGElement>(null);
  const blinkRef = useRef<SVGGElement>(null);
  const ornamentRef = useRef<SVGGElement>(null);

  const rigRef = useRef(createXiaoyangRig(mood));
  const moodRef = useRef<CompanionMood>(mood);

  useEffect(() => {
    if (moodRef.current !== mood) {
      moodRef.current = mood;
      impulseXiaoyangMoodShift(rigRef.current, mood);
    }
  }, [mood]);

  useEffect(() => {
    const getRefs = () => ({
      head: headRef.current,
      wool: woolRef.current,
      earL: earLRef.current,
      earR: earRRef.current,
      gaze: gazeRef.current,
      blink: blinkRef.current,
      ornament: ornamentRef.current,
    });

    const paintStatic = () => {
      const pose = evaluateXiaoyangFrame(rigRef.current, moodRef.current, 0, 0, true);
      applyPoseToRefs(pose, getRefs());
    };

    if (!animated || reducedMotion || typeof window === "undefined") {
      paintStatic();
      return;
    }

    let rafId = 0;
    let lastTs = 0;
    let elapsedSec = 0;
    let disposed = false;

    const tick = (ts: number) => {
      rafId = 0;
      if (disposed) return;
      if (isMotionPausedInEnvironment(reducedMotion)) {
        lastTs = 0;
        return;
      }
      const dtSec = lastTs > 0 ? Math.min(0.05, Math.max(0, (ts - lastTs) / 1000)) : 1 / 60;
      lastTs = ts;
      elapsedSec += dtSec;
      const pose = evaluateXiaoyangFrame(rigRef.current, moodRef.current, elapsedSec, dtSec, false);
      applyPoseToRefs(pose, getRefs());
      rafId = window.requestAnimationFrame(tick);
    };

    const syncRunState = () => {
      if (disposed) return;
      if (isMotionPausedInEnvironment(reducedMotion)) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        lastTs = 0;
        paintStatic();
        return;
      }
      if (!rafId) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    syncRunState();
    const obs =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncRunState)
        : null;
    obs?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [...PAUSE_ROOT_ATTRS],
    });
    document.addEventListener("visibilitychange", syncRunState);
    window.addEventListener("focus", syncRunState);
    window.addEventListener("pointerdown", syncRunState, { passive: true, capture: true });

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      obs?.disconnect();
      document.removeEventListener("visibilitychange", syncRunState);
      window.removeEventListener("focus", syncRunState);
      window.removeEventListener("pointerdown", syncRunState, { capture: true });
    };
  }, [animated, reducedMotion, mood]);

  const preset = XIAOYANG_MOOD_PRESETS[mood] ?? XIAOYANG_MOOD_PRESETS.idle;
  const isMini = variant === "mini";
  const strokeW = isMini ? 2.5 : 2.15;
  const paperGradId = `xy-paper-${uid}`;
  const woolGradId = `xy-wool-${uid}`;

  return (
    <svg
      className={`xy-living-svg is-${variant} is-mood-${mood}${className ? ` ${className}` : ""}`}
      viewBox="0 0 64 64"
      width={size}
      height={size}
      role="img"
      aria-label={`小羊（${mood}）`}
      data-xiaoyang-mood={mood}
    >
      <defs>
        <radialGradient id={paperGradId} cx="38%" cy="30%" r="72%">
          <stop offset="0%" className="xy-paper-hi" />
          <stop offset="100%" className="xy-paper-lo" />
        </radialGradient>
        <linearGradient id={woolGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" className="xy-wool-hi" />
          <stop offset="100%" className="xy-wool-lo" />
        </linearGradient>
      </defs>

      {/* Soft subtle monochrome ink paper backdrop in portrait mode */}
      {!isMini ? (
        <circle cx="32" cy="32" r="30.5" className="xy-backdrop-disc" />
      ) : null}

      {/* Articulated Xiaoyang chibi head assembly */}
      <g ref={headRef} className={isMini ? "asst-grok-head xy-head-group" : "xy-head-group"}>
        {/* Left & Right soft manga lamb ears with independent spring hinges */}
        <g ref={earLRef} className="xy-ear-left">
          <path
            d="M 15.8 29.5 C 7.5 28.5, 5.2 37.8, 9.8 41.2 C 13.2 43.4, 16.4 39.2, 16.5 34.8 Z"
            fill={`url(#${paperGradId})`}
            className="xy-ink-stroke"
            strokeWidth={strokeW}
            strokeLinejoin="round"
          />
          <path
            d="M 14.3 32.8 C 10.7 33.2, 9.5 37.2, 11.4 38.6"
            className="xy-ear-inner"
            strokeWidth={strokeW * 0.72}
            strokeLinecap="round"
            fill="none"
          />
        </g>

        <g ref={earRRef} className="xy-ear-right">
          <path
            d="M 48.2 29.5 C 56.5 28.5, 58.8 37.8, 54.2 41.2 C 50.8 43.4, 47.6 39.2, 47.5 34.8 Z"
            fill={`url(#${paperGradId})`}
            className="xy-ink-stroke"
            strokeWidth={strokeW}
            strokeLinejoin="round"
          />
          <path
            d="M 49.7 32.8 C 53.3 33.2, 54.5 37.2, 52.6 38.6"
            className="xy-ear-inner"
            strokeWidth={strokeW * 0.72}
            strokeLinecap="round"
            fill="none"
          />
        </g>

        {/* Tiny curled manga lamb horns tucked behind wool crown */}
        <path
          d="M 18.8 23.2 C 15.2 18.2, 19.6 13.6, 23.4 16.8"
          fill="none"
          className="xy-ink-stroke"
          strokeWidth={strokeW}
          strokeLinecap="round"
        />
        <path
          d="M 45.2 23.2 C 48.8 18.2, 44.4 13.6, 40.6 16.8"
          fill="none"
          className="xy-ink-stroke"
          strokeWidth={strokeW}
          strokeLinecap="round"
        />

        {/* Lower manga neck / sweater collar hint in portrait mode */}
        {!isMini ? (
          <path
            d="M 22.5 52.2 C 25.5 56.5, 38.5 56.5, 41.5 52.2"
            fill="none"
            className="xy-collar-stroke"
            strokeWidth={strokeW * 0.9}
            strokeLinecap="round"
          />
        ) : null}

        {/* Clean anime-ink face contour */}
        <path
          d="M 16.2 33.5 C 16.2 24.4, 23.0 19.5, 32 19.5 C 41.0 19.5, 47.8 24.4, 47.8 33.5 C 47.8 44.6, 41.2 51.4, 32 51.4 C 22.8 51.4, 16.2 44.6, 16.2 33.5 Z"
          fill={`url(#${paperGradId})`}
          className="xy-ink-stroke xy-face-shell"
          strokeWidth={strokeW}
        />

        {/* Scalloped fluffy cloud wool crown with squash-and-stretch */}
        <g ref={woolRef} className="xy-wool-crown">
          <path
            d="M 15.4 28.4 C 13.4 23.8, 16.5 18.4, 21.6 18.8 C 23.2 14.0, 29.2 12.6, 32.8 15.4 C 36.2 12.4, 42.6 14.2, 43.8 19.0 C 48.6 18.8, 51.4 24.2, 48.6 28.6 C 45.4 26.2, 41.2 26.8, 38.4 28.4 C 35.8 25.2, 28.8 25.0, 26.0 28.4 C 23.0 26.6, 18.6 26.2, 15.4 28.4 Z"
            fill={`url(#${woolGradId})`}
            className="xy-ink-stroke"
            strokeWidth={strokeW}
            strokeLinejoin="round"
          />
          {/* Subtle manga ink tuft curl accent */}
          <path
            d="M 28.2 20.6 C 29.6 18.6, 33.4 18.6, 34.4 20.8"
            fill="none"
            className="xy-wool-accent"
            strokeWidth={strokeW * 0.72}
            strokeLinecap="round"
          />
        </g>

        {/* Rodrigues spherical gazing & naturally blinking anime eyes + cheek hatch */}
        <g ref={gazeRef} className={isMini ? "asst-grok-gaze xy-gaze-group" : "xy-gaze-group"}>
          {/* Manga cheek blush lines */}
          {preset.cheekBlush > 0.2 ? (
            <g className="xy-cheek-blush" opacity={preset.cheekBlush}>
              <line x1="20.4" y1="40.8" x2="22.1" y2="39.3" strokeWidth="1.25" strokeLinecap="round" />
              <line x1="22.5" y1="41.1" x2="24.2" y2="39.6" strokeWidth="1.25" strokeLinecap="round" />
              <line x1="40.0" y1="41.1" x2="41.7" y2="39.6" strokeWidth="1.25" strokeLinecap="round" />
              <line x1="42.1" y1="40.8" x2="43.8" y2="39.3" strokeWidth="1.25" strokeLinecap="round" />
            </g>
          ) : null}

          <g ref={blinkRef} className={isMini ? "asst-grok-blink xy-blink-group" : "xy-blink-group"}>
            {preset.eyeStyle === "happy-arc" ? (
              <>
                <path
                  d="M 21.6 36.2 Q 25.0 32.2 28.4 36.2"
                  fill="none"
                  className={isMini ? "asst-grok-eye xy-eye-stroke" : "xy-eye-stroke"}
                  strokeWidth={strokeW * 1.08}
                  strokeLinecap="round"
                />
                <path
                  d="M 35.6 36.2 Q 39.0 32.2 42.4 36.2"
                  fill="none"
                  className={isMini ? "asst-grok-eye xy-eye-stroke" : "xy-eye-stroke"}
                  strokeWidth={strokeW * 1.08}
                  strokeLinecap="round"
                />
              </>
            ) : preset.eyeStyle === "sleepy" ? (
              <>
                <path
                  d="M 21.8 35.8 Q 25.0 38.2 28.2 35.8"
                  fill="none"
                  className={isMini ? "asst-grok-eye xy-eye-stroke" : "xy-eye-stroke"}
                  strokeWidth={strokeW}
                  strokeLinecap="round"
                />
                <path
                  d="M 35.8 35.8 Q 39.0 38.2 42.2 35.8"
                  fill="none"
                  className={isMini ? "asst-grok-eye xy-eye-stroke" : "xy-eye-stroke"}
                  strokeWidth={strokeW}
                  strokeLinecap="round"
                />
              </>
            ) : (
              <>
                {/* Left eye */}
                <ellipse
                  cx="25.0"
                  cy="35.6"
                  rx={preset.eyeStyle === "wide" ? 3.25 : 2.85}
                  ry={preset.eyeStyle === "wide" ? 3.85 : preset.eyeStyle === "focused" ? 2.75 : 3.45}
                  className={isMini ? "asst-grok-eye xy-eye-fill" : "xy-eye-fill"}
                />
                <circle cx="24.0" cy="34.2" r={preset.eyeStyle === "wide" ? 1.15 : 0.95} className="xy-eye-spark" />
                {preset.eyeStyle === "wide" ? (
                  <circle cx="26.2" cy="37.0" r="0.55" className="xy-eye-spark" />
                ) : null}

                {/* Right eye */}
                <ellipse
                  cx="39.0"
                  cy="35.6"
                  rx={preset.eyeStyle === "wide" ? 3.25 : 2.85}
                  ry={preset.eyeStyle === "wide" ? 3.85 : preset.eyeStyle === "focused" ? 2.75 : 3.45}
                  className={isMini ? "asst-grok-eye xy-eye-fill" : "xy-eye-fill"}
                />
                <circle cx="38.0" cy="34.2" r={preset.eyeStyle === "wide" ? 1.15 : 0.95} className="xy-eye-spark" />
                {preset.eyeStyle === "wide" ? (
                  <circle cx="40.2" cy="37.0" r="0.55" className="xy-eye-spark" />
                ) : null}

                {/* Subtle focused brow / lid slant */}
                {preset.eyeStyle === "focused" ? (
                  <>
                    <line x1="21.8" y1="31.3" x2="28.0" y2="32.1" className="xy-ink-stroke" strokeWidth="1.5" strokeLinecap="round" />
                    <line x1="42.2" y1="31.3" x2="36.0" y2="32.1" className="xy-ink-stroke" strokeWidth="1.5" strokeLinecap="round" />
                  </>
                ) : null}
              </>
            )}
          </g>

          {/* Expressive manga mouth */}
          {preset.mouthStyle === "open-happy" ? (
            <path
              d="M 28.6 42.0 Q 32.0 46.8 35.4 42.0 Z"
              className="xy-mouth-fill"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          ) : preset.mouthStyle === "oh" ? (
            <circle cx="32.0" cy="43.2" r="2.0" fill="none" className="xy-ink-stroke" strokeWidth="1.7" />
          ) : preset.mouthStyle === "thought" ? (
            <path
              d="M 29.4 43.2 Q 31.4 42.2 33.8 43.4"
              fill="none"
              className="xy-ink-stroke"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          ) : preset.mouthStyle === "alert" ? (
            <path
              d="M 29.4 44.0 Q 32.0 41.2 34.6 44.0"
              fill="none"
              className="xy-ink-stroke"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          ) : preset.mouthStyle === "sleepy" ? (
            <ellipse cx="32.0" cy="43.4" rx="1.6" ry="1.2" fill="none" className="xy-ink-stroke" strokeWidth="1.45" />
          ) : (
            <path
              d="M 28.8 42.2 Q 30.4 44.2 32.0 42.8 Q 33.6 44.2 35.2 42.2"
              fill="none"
              className="xy-ink-stroke"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </g>
      </g>

      {/* Floating mood-specific manga micro-ornament (top-right corner) */}
      {preset.ornament !== "none" ? (
        <g ref={ornamentRef} className="xy-ornament-group" aria-hidden="true">
          {preset.ornament === "sparkles" ? (
            <>
              <path d="M 52 9 L 53.3 12.7 L 57 14 L 53.3 15.3 L 52 19 L 50.7 15.3 L 47 14 L 50.7 12.7 Z" className="xy-ornament-fill" />
              <circle cx="12" cy="14" r="1.5" className="xy-ornament-fill" />
            </>
          ) : preset.ornament === "wave" ? (
            <>
              <path d="M 49 11 Q 53 9 55 13" fill="none" className="xy-ornament-stroke" strokeWidth="1.8" strokeLinecap="round" />
              <path d="M 51 15 Q 55 13 57 17" fill="none" className="xy-ornament-stroke" strokeWidth="1.6" strokeLinecap="round" />
            </>
          ) : preset.ornament === "question" ? (
            <>
              <path d="M 49.5 11.5 C 49.5 8.8, 54.5 8.8, 54.5 11.5 C 54.5 13.4, 52.0 13.8, 52.0 15.6" fill="none" className="xy-ornament-stroke" strokeWidth="1.9" strokeLinecap="round" />
              <circle cx="52.0" cy="18.3" r="1.15" className="xy-ornament-fill" />
            </>
          ) : preset.ornament === "listen" ? (
            <>
              <path d="M 51 12.5 A 5 5 0 0 1 51 19.5" fill="none" className="xy-ornament-stroke" strokeWidth="1.7" strokeLinecap="round" />
              <path d="M 54.5 10.5 A 8 8 0 0 1 54.5 21.5" fill="none" className="xy-ornament-stroke" strokeWidth="1.5" strokeLinecap="round" opacity="0.65" />
            </>
          ) : preset.ornament === "thought" ? (
            <>
              <circle cx="48.5" cy="18.5" r="1.4" className="xy-ornament-fill" opacity="0.7" />
              <circle cx="52.0" cy="14.5" r="2.2" className="xy-ornament-fill" opacity="0.88" />
              <circle cx="55.8" cy="9.8" r="2.9" fill="none" className="xy-ornament-stroke" strokeWidth="1.6" />
            </>
          ) : preset.ornament === "search" ? (
            <>
              <circle cx="51.5" cy="12.5" r="3.4" fill="none" className="xy-ornament-stroke" strokeWidth="1.8" />
              <line x1="54.0" y1="15.1" x2="56.8" y2="17.9" className="xy-ornament-stroke" strokeWidth="1.9" strokeLinecap="round" />
            </>
          ) : preset.ornament === "code" ? (
            <>
              <polyline points="48.5,10.5 45.8,13.5 48.5,16.5" fill="none" className="xy-ornament-stroke" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
              <polyline points="54.5,10.5 57.2,13.5 54.5,16.5" fill="none" className="xy-ornament-stroke" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
            </>
          ) : preset.ornament === "clock" ? (
            <>
              <circle cx="52" cy="13.5" r="4.3" fill="none" className="xy-ornament-stroke" strokeWidth="1.7" />
              <polyline points="52,11.0 52,13.6 54.1,14.8" fill="none" className="xy-ornament-stroke" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </>
          ) : preset.ornament === "pulse" ? (
            <polyline points="45,14 48.2,14 50.0,10.2 52.3,17.5 54.2,13.2 57.5,13.2" fill="none" className="xy-ornament-stroke" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          ) : preset.ornament === "alert" ? (
            <>
              <line x1="52.5" y1="8.8" x2="52.5" y2="14.8" className="xy-ornament-alert" strokeWidth="2.2" strokeLinecap="round" />
              <circle cx="52.5" cy="18.1" r="1.25" className="xy-ornament-alert-fill" />
            </>
          ) : preset.ornament === "zzz" ? (
            <path d="M 48.5 10.5 L 54.5 10.5 L 48.5 16.5 L 54.5 16.5" fill="none" className="xy-ornament-stroke" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" opacity="0.75" />
          ) : null}
        </g>
      ) : null}
    </svg>
  );
});
